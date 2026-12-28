import { randomUUID } from 'node:crypto';
import {
  PROGRAM_DIAGNOSTIC_CODES,
  diffProgramAgainstGraph,
  programDocumentDigest,
  programDocumentJsonSchema,
  validateProgramDocument,
  type ProgramDiagnostic,
  type ProgramDocument,
  type ProgramDiff,
} from '@ophinion/program';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import {
  PROGRAM_GENERATION_ERROR_CODE_MAX_LENGTH,
  PROGRAM_GENERATION_ERROR_MESSAGE_MAX_LENGTH,
  PROGRAM_GENERATION_GOAL_MAX_LENGTH,
  PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH,
  PROGRAM_GENERATION_LIST_DEFAULT_LIMIT,
  PROGRAM_GENERATION_LIST_MAX_LIMIT,
  PROGRAM_GENERATION_MATERIAL_MAX_LENGTH,
  PROGRAM_GENERATION_MAX_ATTEMPTS,
  PROGRAM_GENERATION_STATUSES,
  PROGRAM_GENERATION_TITLE_MAX_LENGTH,
  ProgramDiagnosticSchema,
  ProgramDiffSchema,
  ProgramGenerationRecordSchema,
  ProgramGenerationRequestSchema,
  type ProgramGenerationListResult,
  type ProgramGenerationRecord,
  type ProgramGenerationRequest,
  type ProgramGenerationSource,
  type ProgramGenerationSourceSummary,
  type ProgramGenerationStatus,
} from '@ophinion/protocol/program';
import type {
  ChatMessage,
  ChatSessionsSnapshot,
  ChatTranscriptSnapshot,
  JsonSchema,
  LlmErrorCode,
  TaskBudget,
  TaskMessage,
  TaskRecord,
  TaskRoute,
  TaskSubmitRequest,
  TaskSubmitResponse,
  TaskStatus,
} from '@ophinion/protocol/llm';
import { TaskRouteSchema } from '@ophinion/protocol/llm';
import { LLM_MESSAGE_MAX_LENGTH } from '@ophinion/protocol/llm/descriptor';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import type { DaemonDatabase } from '../database/index.js';
import { SyncDomainError, type SyncTransactionCommitResult } from '../sync/index.js';
import { ChatStoreError } from './chat-store.js';
import { GatewayError, toGatewayErrorEnvelope } from './errors.js';
import { parseStructuredJson } from './structured-output.js';
import { canonicalJson, sha256Hex } from './task-store.js';

const DEFAULT_MAX_WALL_MS = 120_000;
const SOURCE_CONTEXT_MAX_CHARS = 24_000;
const GRAPH_CONTEXT_MAX_CHARS = 12_000;
const CHAT_TRANSCRIPT_MAX_CHARS = 12_000;
const PREVIOUS_OUTPUT_MAX_CHARS = 24_000;
const MAX_STORED_DIAGNOSTICS = 100;
const MAX_REPAIR_DIAGNOSTICS = 8;
const MAX_ERROR_MESSAGE_CHARS = PROGRAM_GENERATION_ERROR_MESSAGE_MAX_LENGTH;
const MAX_ERROR_CODE_CHARS = PROGRAM_GENERATION_ERROR_CODE_MAX_LENGTH;
const MAX_DIAGNOSTIC_PATH_CHARS = 512;
const STATUS_SET = new Set<string>(PROGRAM_GENERATION_STATUSES);
const CORRUPT_RECORD_MESSAGE = 'Stored program generation record is unreadable';
const INTERNAL_MESSAGE = 'The program generation service could not complete the request';
const MAX_MS = 8.64e15;

export interface ProgramGenerationGatewayPort {
  submitTask(callerId: string, request: TaskSubmitRequest): Promise<TaskSubmitResponse>;
  getTask(callerId: string, taskId: string): Promise<TaskRecord>;
  cancelTask(
    callerId: string,
    taskId: string,
  ): Promise<{ taskId: string; status: TaskStatus; cancelled: boolean }>;
  taskStore: { list(): TaskRecord[] };
}

export interface ProgramGenerationChatPort {
  list(page?: SyncPageRequest): ChatSessionsSnapshot;
  transcript(sessionId: string, page?: SyncPageRequest): ChatTranscriptSnapshot;
  taskContent: { redactText(text: string): string };
}

export interface ProgramGenerationLearningPort {
  conceptViews(): readonly LearningConceptView[];
  commitProgramIntent(intent: unknown): Promise<SyncTransactionCommitResult>;
  programReviewFingerprint?(document: ProgramDocument): string;
  commitReviewedProgramIntent?(
    intent: unknown,
    expectedGraphFingerprint: string,
  ): Promise<SyncTransactionCommitResult>;
}

export interface ProgramGenerationSourceSnapshot {
  readonly summary: ProgramGenerationSourceSummary;
  readonly source: ProgramGenerationSource;
  readonly promptContext: string;
}

export interface ProgramGenerationSubmitOptions {
  readonly offer?: { readonly sessionId: string; readonly messageId: string };
  readonly parentGenerationId?: string;
  /** Explicit goal used for a safe, bounded chat source instead of hidden step data. */
  readonly scopedChatGoal?: string;
  readonly throughMessageId?: string;
  readonly sourceSnapshot?: ProgramGenerationSourceSnapshot;
}

export interface RevisionSourceOptions {
  readonly scopedChatGoal?: string;
  readonly throughMessageId?: string;
}

export interface ReviseProgramGenerationInput extends RevisionSourceOptions {
  readonly generationId: string;
  readonly instruction: string;
  readonly operationId: string;
}

export interface ApplyReviewedProgramInput {
  readonly generationId: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly expectedDocumentDigest: string;
  readonly expectedGraphFingerprint: string;
}

export interface ProgramGenerationServiceDeps {
  database: DaemonDatabase;
  gateway: ProgramGenerationGatewayPort;
  chat: ProgramGenerationChatPort;
  learning: ProgramGenerationLearningPort;
  now?: () => number;
  idFactory?: () => string;
  reportError?: (error: unknown, context: string) => void;
}

interface ProgramGenerationRow {
  id: string;
  caller_id: string;
  idempotency_key: string;
  payload_hash: string;
  source_kind: string;
  chat_session_id: string | null;
  source_title: string | null;
  instruction: string | null;
  status: string;
  task_id: string | null;
  attempts: number;
  max_attempts: number;
  document_json: string | null;
  digest: string | null;
  diagnostics_json: string | null;
  error_code: string | null;
  error_message: string | null;
  error_retryable: number | null;
  applied_diff_json: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  applied_at: number | null;
  rejected_at: number | null;
  applied_sync_id: number | null;
  route_json: string | null;
  offer_session_id: string | null;
  offer_message_id: string | null;
  parent_generation_id: string | null;
}

interface SafeError {
  code: string;
  message: string;
  retryable: boolean;
}

interface NormalizedSourceText {
  summary: ProgramGenerationSourceSummary;
  source: ProgramGenerationSource;
  promptContext: string;
}

type SyncDetailValue = string | number | boolean | null;
type SyncDetailRecord = Record<string, SyncDetailValue>;

function endsWithHighSurrogate(value: string): boolean {
  if (value.length === 0) return false;
  const code = value.charCodeAt(value.length - 1);
  return code >= 0xd800 && code <= 0xdbff;
}

function clipText(value: string, maxLength: number): string {
  if (maxLength <= 0) return '';
  if (value.length <= maxLength) return value;
  const end = maxLength - 1;
  let prefix = value.slice(0, end);
  if (endsWithHighSurrogate(prefix)) prefix = prefix.slice(0, -1);
  return `${prefix}…`;
}

function stripNul(value: string): string {
  return value.includes('\u0000') ? value.split('\u0000').join('') : value;
}

function stripControlChars(value: string): string {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) continue;
    result += value[index] ?? '';
  }
  return result;
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isGenerationStatus(value: string): value is ProgramGenerationStatus {
  return STATUS_SET.has(value);
}

function msToIso(ms: number): string {
  return new Date(ms).toISOString();
}

function taskStatusToActiveStatus(status: TaskStatus): 'queued' | 'running' {
  return status === 'queued' ? 'queued' : 'running';
}

function isTerminalStatus(status: ProgramGenerationStatus): boolean {
  return (
    status === 'ready' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'applied' ||
    status === 'rejected'
  );
}

function syncCodeToLlmCode(code: string): LlmErrorCode {
  switch (code) {
    case 'invalid_request':
    case 'unauthorized':
    case 'not_found':
    case 'conflict':
    case 'too_large':
    case 'unsupported':
    case 'internal':
      return code;
    case 'rejected':
      return 'conflict';
    case 'unavailable':
      return 'llm_unavailable';
    case 'timeout':
      return 'llm_timeout';
    default:
      return 'internal';
  }
}

function boundedSyncDetails(
  details: SyncDetailRecord | undefined,
  redact: (text: string) => string,
): SyncDetailRecord | undefined {
  if (details === undefined) return undefined;
  const result: SyncDetailRecord = {};
  let count = 0;
  for (const [key, value] of Object.entries(details)) {
    if (count >= 32) break;
    const cleanKey = stripControlChars(key).slice(0, 64);
    if (cleanKey.length === 0) continue;
    result[cleanKey] = typeof value === 'string' ? clipText(redact(value), 512) : value;
    count += 1;
  }
  return count === 0 ? undefined : result;
}

export class ProgramGenerationService {
  private readonly database: DaemonDatabase;
  private readonly gateway: ProgramGenerationGatewayPort;
  private readonly chat: ProgramGenerationChatPort;
  private readonly learning: ProgramGenerationLearningPort;
  private readonly now: () => number;
  private readonly idFactory: () => string;
  private readonly reportError: (error: unknown, context: string) => void;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(deps: ProgramGenerationServiceDeps) {
    this.database = deps.database;
    this.gateway = deps.gateway;
    this.chat = deps.chat;
    this.learning = deps.learning;
    this.now = deps.now ?? Date.now;
    this.idFactory = deps.idFactory ?? randomUUID;
    this.reportError = deps.reportError ?? (() => undefined);
  }

  async initialize(): Promise<void> {
    const rows = this.database.read((sql) =>
      sql.all<{ id: string }>(
        `SELECT id FROM program_generations
         WHERE status IN ('queued', 'running')
         ORDER BY created_at ASC, rowid ASC`,
      ),
    );
    for (const entry of rows) {
      try {
        await this.withLock(this.generationLockKey(entry.id), async () => {
          const row = this.loadRowById(entry.id);
          if (row === undefined) return;
          if (row.status !== 'queued' && row.status !== 'running') return;
          await this.reconcileRow(row);
        });
      } catch (error) {
        this.report(error, `initialize:${entry.id}`);
      }
    }
  }

  async submit(
    callerId: string,
    request: ProgramGenerationRequest,
    options?: ProgramGenerationSubmitOptions,
  ): Promise<ProgramGenerationRecord> {
    return await this.guard('submit', async () => {
      if (
        typeof callerId !== 'string' ||
        callerId.trim().length === 0 ||
        callerId.includes('\u0000')
      ) {
        throw new GatewayError({ code: 'invalid_request', message: 'Caller id is invalid' });
      }
      const parsed = ProgramGenerationRequestSchema.safeParse(request);
      if (!parsed.success) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'Invalid program generation request',
        });
      }
      const validated = parsed.data;
      if (validated.idempotencyKey.includes('\u0000')) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'Invalid program generation request',
        });
      }
      return await this.withLock(
        this.submitLockKey(callerId, validated.idempotencyKey),
        async () => {
          const payloadHash = this.payloadHash(validated);
          const existing = this.findRowByIdempotencyKey(callerId, validated.idempotencyKey);
          if (existing !== undefined) {
            return await this.resolveExistingSubmission(callerId, existing, payloadHash);
          }

          const nowMs = this.clockNow();
          const budget = validated.budget ?? { maxWallMs: DEFAULT_MAX_WALL_MS };
          const deadlineAt = validated.deadlineAt ?? msToIso(nowMs + budget.maxWallMs);
          const deadlineMs = Date.parse(deadlineAt);
          if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) {
            throw new GatewayError({
              code: 'invalid_request',
              message: 'Program generation deadlineAt must be in the future',
            });
          }
          const source =
            options?.sourceSnapshot ??
            this.loadSource(validated, options?.scopedChatGoal, options?.throughMessageId);
          const redactedInstruction =
            validated.instruction === undefined
              ? undefined
              : this.boundInstruction(validated.instruction);
          const row = this.createInitialRow({
            id: this.nextId(),
            callerId,
            payloadHash,
            request: validated,
            source,
            instruction: redactedInstruction,
            options,
          });
          try {
            this.insertRow(row);
          } catch (error) {
            const raced = this.findRowByIdempotencyKey(callerId, validated.idempotencyKey);
            if (raced !== undefined) {
              return await this.resolveExistingSubmission(callerId, raced, payloadHash);
            }
            throw error;
          }
          return await this.submitInitialTask(
            callerId,
            row,
            validated,
            source,
            redactedInstruction,
            budget,
            deadlineAt,
          );
        },
      );
    });
  }

  async get(callerId: string, generationId: string): Promise<ProgramGenerationRecord> {
    return await this.guard('get', async () =>
      this.withLock(this.generationLockKey(generationId), async () => {
        const row = this.requireRow(callerId, generationId);
        const reconciled = await this.reconcileRow(row);
        return this.projectRow(reconciled);
      }),
    );
  }

  async list(callerId: string, limit?: number): Promise<ProgramGenerationListResult> {
    return await this.guard('list', async () => {
      const effectiveLimit = limit ?? PROGRAM_GENERATION_LIST_DEFAULT_LIMIT;
      if (
        !Number.isSafeInteger(effectiveLimit) ||
        effectiveLimit < 1 ||
        effectiveLimit > PROGRAM_GENERATION_LIST_MAX_LIMIT
      ) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'Program generation list limit is invalid',
        });
      }
      const active = this.database.read((sql) =>
        sql.all<{ id: string }>(
          `SELECT id FROM program_generations
           WHERE caller_id = ? AND status IN ('queued', 'running')
           ORDER BY created_at DESC, rowid DESC`,
          callerId,
        ),
      );
      for (const entry of active) {
        await this.withLock(this.generationLockKey(entry.id), async () => {
          const row = this.loadRow(callerId, entry.id);
          if (row === undefined) return;
          if (row.status !== 'queued' && row.status !== 'running') return;
          await this.reconcileRow(row);
        });
      }
      const rows = this.database.read((sql) =>
        sql.all<ProgramGenerationRow>(
          `SELECT ${this.columns()} FROM program_generations
           WHERE caller_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
          callerId,
          effectiveLimit,
        ),
      );
      const generations = rows.map((row) => this.projectRow(row));
      return { generations };
    });
  }

  async cancel(callerId: string, generationId: string): Promise<ProgramGenerationRecord> {
    return await this.guard('cancel', async () =>
      this.withLock(this.generationLockKey(generationId), async () => {
        let row = this.requireRow(callerId, generationId);
        const activeWithoutTask =
          (row.status === 'queued' || row.status === 'running') &&
          row.task_id === null &&
          this.findInitialTask(row) === undefined;
        if (!activeWithoutTask) row = await this.reconcileRow(row);
        if (row.status !== 'queued' && row.status !== 'running') {
          throw new GatewayError({
            code: 'conflict',
            message: 'Only active program generations can be cancelled',
          });
        }
        if (row.task_id !== null) {
          try {
            await this.gateway.cancelTask(callerId, row.task_id);
          } catch (error) {
            if (!(error instanceof GatewayError && error.code === 'not_found')) throw error;
          }
        }
        return this.projectRow(this.markCancelled(row));
      }),
    );
  }

  private markCancelled(row: ProgramGenerationRow): ProgramGenerationRow {
    const nowMs = this.clockNow();
    row.status = 'cancelled';
    row.finished_at = nowMs;
    row.updated_at = nowMs;
    row.error_code = null;
    row.error_message = null;
    row.error_retryable = null;
    this.persistMutable(row);
    return row;
  }

  async apply(callerId: string, generationId: string): Promise<ProgramGenerationRecord> {
    return await this.guard('apply', async () =>
      this.withLock(this.generationLockKey(generationId), async () => {
        const row = await this.reconcileRow(this.requireRow(callerId, generationId));
        if (row.offer_session_id !== null || row.offer_message_id !== null) {
          throw new GatewayError({
            code: 'conflict',
            message: 'Review and confirm this program before applying it',
            domainCode: 'program.review_required',
          });
        }
        if (row.status === 'applied') return this.projectRow(row);
        if (row.status !== 'ready') {
          throw new GatewayError({
            code: 'conflict',
            message: 'Only ready program generations can be applied',
          });
        }
        const document = this.documentOfRow(row);
        const diff = diffProgramAgainstGraph(document, this.learning.conceptViews());
        let result: SyncTransactionCommitResult;
        try {
          result = await this.learning.commitProgramIntent({ kind: 'applyProgram', document });
        } catch (error) {
          if (error instanceof SyncDomainError) throw this.mapSyncFailure(error);
          throw error;
        }
        if (result.status === 'rejected') {
          throw this.mapSyncFailure(result.error);
        }
        return this.projectRow(this.markApplied(row, result.syncId, diff));
      }),
    );
  }

  /**
   * Applies a tutor-reviewed generation only while its exact reviewed document and affected graph
   * state are still current. The fingerprint check and journal append are atomic in the learning
   * writer. Missing review tokens are rejected separately by TutorProgramService.
   */
  async applyReviewed(
    callerId: string,
    input: ApplyReviewedProgramInput,
  ): Promise<ProgramGenerationRecord> {
    return await this.guard('apply', async () =>
      this.withLock(this.generationLockKey(input.generationId), async () => {
        const row = await this.reconcileRow(this.requireRow(callerId, input.generationId));
        if (row.offer_session_id !== input.sessionId || row.offer_message_id !== input.messageId) {
          throw new GatewayError({
            code: 'conflict',
            message: 'This program is not linked to the current conversation offer',
            domainCode: 'program.review_required',
          });
        }
        if (row.status === 'applied') {
          if (row.digest !== input.expectedDocumentDigest) {
            throw new GatewayError({
              code: 'conflict',
              message: 'The program changed since it was reviewed',
              domainCode: 'program.review_stale',
            });
          }
          return this.projectRow(row);
        }
        if (row.status !== 'ready') {
          throw new GatewayError({
            code: 'conflict',
            message: 'Only ready program generations can be applied',
          });
        }
        const document = this.documentOfRow(row);
        if (row.digest !== input.expectedDocumentDigest) {
          throw new GatewayError({
            code: 'conflict',
            message: 'The program changed since it was reviewed',
            domainCode: 'program.review_stale',
          });
        }
        const commitReviewed = this.learning.commitReviewedProgramIntent;
        if (typeof commitReviewed !== 'function') {
          throw new GatewayError({
            code: 'unsupported',
            message: 'Reviewed program apply is unavailable',
          });
        }
        const diff = diffProgramAgainstGraph(document, this.learning.conceptViews());
        let result: SyncTransactionCommitResult;
        try {
          result = await commitReviewed.call(
            this.learning,
            { kind: 'applyProgram', document },
            input.expectedGraphFingerprint,
          );
        } catch (error) {
          if (error instanceof SyncDomainError) throw this.mapSyncFailure(error);
          throw error;
        }
        if (result.status === 'rejected') {
          throw this.mapSyncFailure(result.error);
        }
        return this.projectRow(this.markApplied(row, result.syncId, diff));
      }),
    );
  }

  private markApplied(
    row: ProgramGenerationRow,
    syncId: number,
    diff: ProgramDiff,
  ): ProgramGenerationRow {
    const nowMs = this.clockNow();
    row.status = 'applied';
    row.applied_sync_id = syncId;
    row.applied_at = nowMs;
    row.applied_diff_json = JSON.stringify(diff);
    row.updated_at = nowMs;
    if (row.finished_at === null) row.finished_at = nowMs;
    this.persistMutable(row);
    return row;
  }

  /**
   * Applies a gateway task event without polling. Active transitions update the row directly;
   * terminal transitions reconcile once from the authoritative task result so repair tasks start
   * from the same path as restart recovery.
   */
  async handleTaskEvent(
    callerId: string,
    generationId: string,
    taskId: string,
    status: TaskStatus,
  ): Promise<ProgramGenerationRecord | undefined> {
    return await this.guard('task-event', async () =>
      this.withLock(this.generationLockKey(generationId), async () => {
        const row = this.loadRow(callerId, generationId);
        if (row === undefined || row.task_id !== taskId) return undefined;
        if (isTerminalStatus(row.status as ProgramGenerationStatus)) return this.projectRow(row);
        if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
          return this.projectRow(await this.reconcileRow(row));
        }
        if (status === 'queued' || status === 'running' || status === 'awaiting_permission') {
          const mapped = taskStatusToActiveStatus(status);
          if (row.status !== mapped) {
            row.status = mapped;
            row.updated_at = this.clockNow();
            this.persistMutable(row);
          }
          return this.projectRow(row);
        }
        return this.projectRow(row);
      }),
    );
  }

  /** Starts one durable child generation for an explicit learner revision instruction. */
  async revise(
    callerId: string,
    input: ReviseProgramGenerationInput,
  ): Promise<ProgramGenerationRecord> {
    return await this.guard('submit', async () => {
      if (
        typeof callerId !== 'string' ||
        callerId.trim().length === 0 ||
        callerId.includes('\u0000')
      ) {
        throw new GatewayError({ code: 'invalid_request', message: 'Caller id is invalid' });
      }
      if (
        typeof input.generationId !== 'string' ||
        input.generationId.length === 0 ||
        typeof input.operationId !== 'string' ||
        input.operationId.trim().length === 0 ||
        input.operationId.length > 128 ||
        hasControlChar(input.operationId) ||
        input.operationId.includes('\u0000')
      ) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'Invalid program generation request',
        });
      }
      const instruction = this.boundInstruction(input.instruction);
      return await this.withLock(this.generationLockKey(input.generationId), async () => {
        const parent = this.requireRow(callerId, input.generationId);
        const source = this.revisionSource(parent, input);
        const route = this.routeOfRow(parent);
        const revisionInput = `${parent.id}\u0000${input.operationId}`;
        const idempotencyKey = `program-revise:${sha256Hex(revisionInput)}`;
        const request: ProgramGenerationRequest = {
          source: source.source,
          instruction,
          idempotencyKey,
          ...(route !== undefined ? { route } : {}),
        };
        const parsed = ProgramGenerationRequestSchema.safeParse(request);
        if (!parsed.success) {
          throw new GatewayError({
            code: 'invalid_request',
            message: 'Invalid program generation request',
          });
        }
        const existing = this.findRowByIdempotencyKey(callerId, idempotencyKey);
        if (existing !== undefined) {
          return await this.resolveExistingSubmission(
            callerId,
            existing,
            this.payloadHash(parsed.data),
          );
        }
        if (
          parent.status === 'queued' ||
          parent.status === 'running' ||
          parent.status === 'applied'
        ) {
          throw new GatewayError({
            code: 'conflict',
            message: 'This program generation cannot be revised in its current state',
            domainCode: 'program.invalid_state',
          });
        }
        const offer =
          parent.offer_session_id !== null && parent.offer_message_id !== null
            ? { sessionId: parent.offer_session_id, messageId: parent.offer_message_id }
            : undefined;
        return await this.submit(callerId, parsed.data, {
          ...(offer !== undefined ? { offer } : {}),
          parentGenerationId: parent.id,
          sourceSnapshot: source,
        });
      });
    });
  }

  /** Starts one deterministic paid retry for a failed, cancelled or rejected generation. */
  async retry(
    callerId: string,
    generationId: string,
    operationId: string,
    options?: RevisionSourceOptions,
  ): Promise<ProgramGenerationRecord> {
    return await this.guard('submit', async () => {
      if (
        typeof callerId !== 'string' ||
        callerId.trim().length === 0 ||
        callerId.includes('\u0000')
      ) {
        throw new GatewayError({ code: 'invalid_request', message: 'Caller id is invalid' });
      }
      if (
        typeof operationId !== 'string' ||
        operationId.trim().length === 0 ||
        operationId.length > 128 ||
        hasControlChar(operationId) ||
        operationId.includes('\u0000')
      ) {
        throw new GatewayError({
          code: 'invalid_request',
          message: 'Invalid program generation request',
        });
      }
      return await this.withLock(this.generationLockKey(generationId), async () => {
        const parent = this.requireRow(callerId, generationId);
        const source = this.revisionSource(parent, options);
        const route = this.routeOfRow(parent);
        const retryInput = `${parent.id}\u0000${operationId}`;
        const idempotencyKey = `program-retry:${sha256Hex(retryInput)}`;
        const request: ProgramGenerationRequest = {
          source: source.source,
          ...(parent.instruction !== null ? { instruction: parent.instruction } : {}),
          idempotencyKey,
          ...(route !== undefined ? { route } : {}),
        };
        const parsed = ProgramGenerationRequestSchema.safeParse(request);
        if (!parsed.success) {
          throw new GatewayError({
            code: 'invalid_request',
            message: 'Invalid program generation request',
          });
        }
        const existing = this.findRowByIdempotencyKey(callerId, idempotencyKey);
        if (existing !== undefined) {
          return await this.resolveExistingSubmission(
            callerId,
            existing,
            this.payloadHash(parsed.data),
          );
        }
        if (
          parent.status !== 'failed' &&
          parent.status !== 'cancelled' &&
          parent.status !== 'rejected'
        ) {
          throw new GatewayError({
            code: 'conflict',
            message: 'Only failed, cancelled or rejected program generations can be retried',
            domainCode: 'program.invalid_state',
          });
        }
        const offer =
          parent.offer_session_id !== null && parent.offer_message_id !== null
            ? { sessionId: parent.offer_session_id, messageId: parent.offer_message_id }
            : undefined;
        return await this.submit(callerId, parsed.data, {
          ...(offer !== undefined ? { offer } : {}),
          parentGenerationId: parent.id,
          sourceSnapshot: source,
        });
      });
    });
  }

  async reject(callerId: string, generationId: string): Promise<ProgramGenerationRecord> {
    return await this.guard('reject', async () =>
      this.withLock(this.generationLockKey(generationId), async () => {
        const row = await this.reconcileRow(this.requireRow(callerId, generationId));
        if (row.status !== 'ready') {
          throw new GatewayError({
            code: 'conflict',
            message: 'Only ready program generations can be rejected',
          });
        }
        const nowMs = this.clockNow();
        row.status = 'rejected';
        row.rejected_at = nowMs;
        row.updated_at = nowMs;
        if (row.finished_at === null) row.finished_at = nowMs;
        this.persistMutable(row);
        return this.projectRow(row);
      }),
    );
  }

  private async resolveExistingSubmission(
    callerId: string,
    existing: ProgramGenerationRow,
    payloadHash: string,
  ): Promise<ProgramGenerationRecord> {
    if (existing.payload_hash !== payloadHash) {
      throw new GatewayError({
        code: 'conflict',
        message: 'This idempotency key was already used with a different request',
      });
    }
    const reconciled = await this.withLock(this.generationLockKey(existing.id), async () => {
      const fresh = this.loadRow(callerId, existing.id);
      if (fresh === undefined) {
        throw new GatewayError({
          code: 'not_found',
          message: 'Program generation was not found',
        });
      }
      return await this.reconcileRow(fresh);
    });
    return this.projectRow(reconciled);
  }

  private createInitialRow(input: {
    id: string;
    callerId: string;
    payloadHash: string;
    request: ProgramGenerationRequest;
    source: NormalizedSourceText;
    instruction: string | undefined;
    options?: ProgramGenerationSubmitOptions;
  }): ProgramGenerationRow {
    const initialTime = this.clockNow();
    return {
      id: input.id,
      caller_id: input.callerId,
      idempotency_key: input.request.idempotencyKey,
      payload_hash: input.payloadHash,
      source_kind: input.source.summary.kind,
      chat_session_id: input.source.summary.chatSessionId ?? null,
      source_title: input.source.summary.title ?? null,
      instruction: input.instruction ?? null,
      status: 'queued',
      task_id: null,
      attempts: 0,
      max_attempts: PROGRAM_GENERATION_MAX_ATTEMPTS,
      document_json: null,
      digest: null,
      diagnostics_json: null,
      error_code: null,
      error_message: null,
      error_retryable: null,
      applied_diff_json: null,
      created_at: initialTime,
      updated_at: initialTime,
      finished_at: null,
      applied_at: null,
      rejected_at: null,
      applied_sync_id: null,
      route_json: input.request.route === undefined ? null : JSON.stringify(input.request.route),
      offer_session_id: input.options?.offer?.sessionId ?? null,
      offer_message_id: input.options?.offer?.messageId ?? null,
      parent_generation_id: input.options?.parentGenerationId ?? null,
    };
  }

  private async submitInitialTask(
    callerId: string,
    row: ProgramGenerationRow,
    request: ProgramGenerationRequest,
    source: NormalizedSourceText,
    instruction: string | undefined,
    budget: TaskBudget,
    deadlineAt: string,
  ): Promise<ProgramGenerationRecord> {
    const taskRequest = this.buildInitialTaskRequest(
      row,
      request,
      source,
      instruction,
      budget,
      deadlineAt,
    );
    try {
      const response = await this.gateway.submitTask(callerId, taskRequest);
      row.task_id = response.taskId;
      row.attempts = 1;
      row.status = taskStatusToActiveStatus(response.status);
      row.updated_at = this.clockNow();
      this.persistMutable(row);
      return this.projectRow(row);
    } catch (error) {
      const failure = this.safeError(error);
      const failedAt = this.clockNow();
      row.status = 'failed';
      row.finished_at = failedAt;
      row.updated_at = failedAt;
      row.error_code = failure.code;
      row.error_message = failure.message;
      row.error_retryable = failure.retryable ? 1 : 0;
      try {
        this.persistMutable(row);
      } catch (persistError) {
        this.report(persistError, 'submit:persist-failure');
      }
      throw new GatewayError({
        code: failure.code as LlmErrorCode,
        message: failure.message,
        retryable: failure.retryable,
      });
    }
  }

  private async reconcileRow(row: ProgramGenerationRow): Promise<ProgramGenerationRow> {
    const status = row.status;
    if (!isGenerationStatus(status)) this.corrupt();
    if (isTerminalStatus(status)) return row;

    let taskId = row.task_id;
    if (taskId === null) {
      const match = this.findInitialTask(row);
      if (match === undefined) {
        return this.failRow(
          row,
          'program_generation_interrupted',
          'Generation was interrupted before a task was started',
          true,
        );
      }
      this.attachInitialTask(row, match);
      taskId = match.id;
    }

    const task = await this.loadTask(row, taskId);
    if (task === undefined) {
      return this.failRow(
        row,
        'program_generation_task_missing',
        'Program generation task was not found',
        false,
      );
    }
    if (task.status === 'succeeded') return await this.reconcileSucceededTask(row, task);
    if (task.status === 'failed') return this.applyFailedTask(row, task);
    if (task.status === 'cancelled') return this.applyCancelledTask(row, task);
    if (
      task.status === 'queued' ||
      task.status === 'running' ||
      task.status === 'awaiting_permission'
    ) {
      return this.applyActiveTask(row, task);
    }
    throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
  }

  private findInitialTask(row: ProgramGenerationRow): TaskRecord | undefined {
    const initialKey = this.taskIdempotencyKey(row.id, 0);
    return this.gateway.taskStore
      .list()
      .find(
        (task) =>
          task.callerId === row.caller_id &&
          task.purpose === 'program-generation' &&
          task.idempotencyKey === initialKey,
      );
  }

  private attachInitialTask(row: ProgramGenerationRow, match: TaskRecord): void {
    row.task_id = match.id;
    if (row.attempts < 1) row.attempts = 1;
    row.status = taskStatusToActiveStatus(match.status);
    row.updated_at = this.clockNow();
    this.persistMutable(row);
  }

  private async loadTask(
    row: ProgramGenerationRow,
    taskId: string,
  ): Promise<TaskRecord | undefined> {
    try {
      return await this.gateway.getTask(row.caller_id, taskId);
    } catch (error) {
      if (error instanceof GatewayError && error.code === 'not_found') return undefined;
      throw error;
    }
  }

  private applyActiveTask(row: ProgramGenerationRow, task: TaskRecord): ProgramGenerationRow {
    const mapped = task.status === 'queued' ? 'queued' : 'running';
    if (row.status !== mapped) {
      row.status = mapped;
      row.updated_at = this.clockNow();
      this.persistMutable(row);
    }
    return row;
  }

  private applyCancelledTask(row: ProgramGenerationRow, task: TaskRecord): ProgramGenerationRow {
    const nowMs = this.clockNow();
    row.status = 'cancelled';
    row.finished_at = this.taskFinishedMs(task) ?? nowMs;
    row.updated_at = nowMs;
    row.error_code = null;
    row.error_message = null;
    row.error_retryable = null;
    this.persistMutable(row);
    return row;
  }

  private applyFailedTask(row: ProgramGenerationRow, task: TaskRecord): ProgramGenerationRow {
    const nowMs = this.clockNow();
    const failure = this.taskError(task);
    row.status = 'failed';
    row.task_id = task.id;
    row.finished_at = this.taskFinishedMs(task) ?? nowMs;
    row.updated_at = nowMs;
    row.error_code = failure.code;
    row.error_message = failure.message;
    row.error_retryable = failure.retryable ? 1 : 0;
    this.persistMutable(row);
    return row;
  }

  private async reconcileSucceededTask(
    row: ProgramGenerationRow,
    task: TaskRecord,
  ): Promise<ProgramGenerationRow> {
    const candidate = this.extractCandidate(task);
    if (candidate.ok) {
      const validation = validateProgramDocument(candidate.value);
      if (validation.ok) {
        const document = validation.document;
        const serialized = JSON.stringify(document);
        this.assertNoNul(serialized);
        const nowMs = this.clockNow();
        row.status = 'ready';
        row.task_id = task.id;
        row.document_json = serialized;
        row.digest = programDocumentDigest(document);
        row.diagnostics_json = null;
        row.error_code = null;
        row.error_message = null;
        row.error_retryable = null;
        row.applied_diff_json = null;
        row.finished_at = this.taskFinishedMs(task) ?? nowMs;
        row.updated_at = nowMs;
        this.persistMutable(row);
        return row;
      }
      return await this.handleInvalidOutput(row, task, validation.errors);
    }
    return await this.handleInvalidOutput(row, task, [
      {
        code: PROGRAM_DIAGNOSTIC_CODES.invalidJson,
        path: '$',
        message: candidate.message,
      },
    ]);
  }

  private async handleInvalidOutput(
    row: ProgramGenerationRow,
    task: TaskRecord,
    rawDiagnostics: readonly ProgramDiagnostic[],
  ): Promise<ProgramGenerationRow> {
    const diagnostics = this.sanitizeDiagnostics(rawDiagnostics);
    const diagnosticsJson = JSON.stringify(diagnostics);
    this.assertNoNul(diagnosticsJson);
    if (row.attempts >= row.max_attempts) {
      const nowMs = this.clockNow();
      row.status = 'failed';
      row.task_id = task.id;
      row.document_json = null;
      row.digest = null;
      row.diagnostics_json = diagnosticsJson;
      row.error_code = 'program_invalid_output';
      row.error_message = 'Generated program did not pass validation after repair';
      row.error_retryable = 0;
      row.finished_at = nowMs;
      row.updated_at = nowMs;
      this.persistMutable(row);
      return row;
    }

    const nowMs = this.clockNow();
    const deadlineMs = Date.parse(task.deadlineAt);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) {
      row.status = 'failed';
      row.task_id = task.id;
      row.document_json = null;
      row.digest = null;
      row.diagnostics_json = diagnosticsJson;
      row.error_code = 'llm_timeout';
      row.error_message = 'Generation exceeded its deadline before repair';
      row.error_retryable = 0;
      row.finished_at = nowMs;
      row.updated_at = nowMs;
      this.persistMutable(row);
      return row;
    }

    const remaining = Math.max(1, Math.floor(deadlineMs - nowMs));
    const repairBudget = {
      ...task.budget,
      maxWallMs: Math.max(1, Math.min(task.budget.maxWallMs, remaining)),
    };
    const repairRequest: TaskSubmitRequest = {
      idempotencyKey: this.taskIdempotencyKey(row.id, row.attempts),
      purpose: 'program-generation',
      messages: this.buildRepairMessages(task, diagnostics),
      responseSchema: this.responseSchema(),
      budget: repairBudget,
      deadlineAt: task.deadlineAt,
      ...(task.request.route !== undefined ? { route: task.request.route } : {}),
    };
    let response: TaskSubmitResponse;
    try {
      response = await this.gateway.submitTask(row.caller_id, repairRequest);
    } catch (error) {
      const failure = this.safeError(error);
      const failedAt = this.clockNow();
      row.status = 'failed';
      row.task_id = task.id;
      row.diagnostics_json = diagnosticsJson;
      row.document_json = null;
      row.digest = null;
      row.error_code = failure.code;
      row.error_message = failure.message;
      row.error_retryable = failure.retryable ? 1 : 0;
      row.finished_at = failedAt;
      row.updated_at = failedAt;
      this.persistMutable(row);
      return row;
    }
    const submittedAt = this.clockNow();
    row.task_id = response.taskId;
    row.attempts = Math.min(row.max_attempts, row.attempts + 1);
    row.status = taskStatusToActiveStatus(response.status);
    row.diagnostics_json = diagnosticsJson;
    row.document_json = null;
    row.digest = null;
    row.error_code = null;
    row.error_message = null;
    row.error_retryable = null;
    row.applied_diff_json = null;
    row.finished_at = null;
    row.updated_at = submittedAt;
    this.persistMutable(row);
    return row;
  }

  private revisionChatPrompt(
    row: ProgramGenerationRow,
    taskSource: string | undefined,
    options?: RevisionSourceOptions,
  ): string {
    if (taskSource !== undefined && taskSource.length > 0) return taskSource;
    if (row.chat_session_id === null) this.corrupt();
    if (options?.scopedChatGoal !== undefined) {
      return this.loadChatSource(
        row.chat_session_id,
        options.scopedChatGoal,
        options.throughMessageId,
      ).promptContext;
    }
    return this.loadRevisionChatSource(row.chat_session_id).promptContext;
  }

  private revisionSource(
    row: ProgramGenerationRow,
    options?: RevisionSourceOptions,
  ): ProgramGenerationSourceSnapshot {
    const summary = this.sourceSummaryOfRow(row);
    const task =
      (row.task_id === null
        ? undefined
        : this.gateway.taskStore.list().find((entry) => entry.id === row.task_id)) ??
      this.findInitialTask(row);
    const taskSource = task?.request.messages[2]?.content;
    if (row.source_kind === 'chat') {
      if (row.chat_session_id === null) this.corrupt();
      return {
        summary,
        source: { kind: 'chat', sessionId: row.chat_session_id },
        promptContext: clipText(
          this.revisionChatPrompt(row, taskSource, options),
          SOURCE_CONTEXT_MAX_CHARS,
        ),
      };
    }
    if (taskSource === undefined || taskSource.length === 0) {
      throw new GatewayError({
        code: 'conflict',
        message: 'This program generation cannot be revised because its source is unavailable',
        domainCode: 'program.source_unavailable',
      });
    }
    const source: ProgramGenerationSource =
      row.source_kind === 'goal'
        ? { kind: 'goal', text: clipText(taskSource, PROGRAM_GENERATION_GOAL_MAX_LENGTH) }
        : {
            kind: 'material',
            ...(row.source_title !== null ? { title: row.source_title } : {}),
            text: clipText(taskSource, PROGRAM_GENERATION_MATERIAL_MAX_LENGTH),
          };
    return {
      summary,
      source,
      promptContext: clipText(taskSource, SOURCE_CONTEXT_MAX_CHARS),
    };
  }

  private routeOfRow(row: ProgramGenerationRow): TaskRoute | undefined {
    if (row.route_json === null) return undefined;
    let raw: unknown;
    try {
      raw = JSON.parse(row.route_json);
    } catch {
      this.corrupt();
    }
    const parsed = TaskRouteSchema.safeParse(raw);
    if (!parsed.success) this.corrupt();
    return parsed.data;
  }

  private loadSource(
    request: ProgramGenerationRequest,
    scopedChatGoal?: string,
    throughMessageId?: string,
  ): NormalizedSourceText {
    const source = request.source;
    if (source.kind === 'goal') return this.loadGoalSource(source.text);
    if (source.kind === 'material') return this.loadMaterialSource(source.title, source.text);
    return this.loadChatSource(source.sessionId, scopedChatGoal, throughMessageId);
  }

  private loadGoalSource(rawText: string): NormalizedSourceText {
    const text = clipText(stripNul(this.redact(rawText)), PROGRAM_GENERATION_GOAL_MAX_LENGTH);
    return {
      summary: { kind: 'goal' },
      source: { kind: 'goal', text },
      promptContext: clipText(
        `Source kind: goal\nGoal description:\n${text}`,
        SOURCE_CONTEXT_MAX_CHARS,
      ),
    };
  }

  private loadMaterialSource(rawTitle: string | undefined, rawText: string): NormalizedSourceText {
    const title =
      rawTitle === undefined
        ? undefined
        : clipText(stripNul(this.redact(rawTitle)), PROGRAM_GENERATION_TITLE_MAX_LENGTH);
    const text = clipText(stripNul(this.redact(rawText)), PROGRAM_GENERATION_MATERIAL_MAX_LENGTH);
    const header =
      title === undefined
        ? 'Source kind: material\nMaterial text:'
        : `Source kind: material\nTitle: ${title}\nMaterial text:`;
    return {
      summary: { kind: 'material', ...(title !== undefined ? { title } : {}) },
      source: { kind: 'material', ...(title !== undefined ? { title } : {}), text },
      promptContext: clipText(`${header}\n${text}`, SOURCE_CONTEXT_MAX_CHARS),
    };
  }

  private readChatTranscript(sessionId: string): ChatTranscriptSnapshot {
    try {
      return this.chat.transcript(sessionId);
    } catch (error) {
      if (error instanceof ChatStoreError) {
        throw new GatewayError({
          code: error.code,
          message:
            error.code === 'not_found'
              ? 'Chat session was not found'
              : 'Chat session could not be read',
        });
      }
      throw error;
    }
  }

  private loadRevisionChatSource(sessionId: string): NormalizedSourceText {
    const snapshot = this.readChatTranscript(sessionId);
    const session = snapshot.session;
    const title = clipText(stripNul(this.redact(session.title)), 256);
    const goal =
      session.goal === undefined ? undefined : clipText(stripNul(this.redact(session.goal)), 4000);
    const transcript = this.buildScopedChatTranscriptContext(snapshot.messages);
    const lines = [
      'Source kind: chat session',
      `Session title: ${title}`,
      ...(goal !== undefined && goal.trim().length > 0 ? [`Session goal: ${goal}`] : []),
      'Saved learner messages:',
      transcript.length > 0 ? transcript : '(no usable learner messages)',
    ];
    return {
      summary: { kind: 'chat', chatSessionId: sessionId },
      source: { kind: 'chat', sessionId },
      promptContext: clipText(lines.join('\n'), SOURCE_CONTEXT_MAX_CHARS),
    };
  }

  private loadChatSource(
    sessionId: string,
    scopedChatGoal?: string,
    throughMessageId?: string,
  ): NormalizedSourceText {
    const snapshot = this.readChatTranscript(sessionId);
    const session = snapshot.session;
    const title = clipText(stripNul(this.redact(session.title)), 256);
    if (scopedChatGoal !== undefined) {
      // The committed tutor offer owns the explicit goal. Only learner-authored messages are
      // included so study references, grades and assistant teaching never enter generation context.
      const goal = clipText(
        stripNul(this.redact(scopedChatGoal)),
        PROGRAM_GENERATION_GOAL_MAX_LENGTH,
      );
      const transcript = this.buildScopedChatTranscriptContext(snapshot.messages, throughMessageId);
      const lines = [
        'Source kind: chat session',
        `Session title: ${title}`,
        `Explicit goal:\n${goal}`,
        'Saved learner messages:',
        transcript.length > 0 ? transcript : '(no usable learner messages)',
      ];
      return {
        summary: { kind: 'chat', chatSessionId: sessionId },
        source: { kind: 'chat', sessionId },
        promptContext: clipText(lines.join('\n'), SOURCE_CONTEXT_MAX_CHARS),
      };
    }
    const goal =
      session.goal === undefined ? undefined : clipText(stripNul(this.redact(session.goal)), 4000);
    const transcript = this.buildChatTranscriptContext(snapshot.messages);
    const lines = [
      'Source kind: chat session',
      `Session title: ${title}`,
      ...(goal !== undefined && goal.trim().length > 0 ? [`Session goal: ${goal}`] : []),
      'Recent conversation:',
      transcript.length > 0 ? transcript : '(no usable conversation messages)',
    ];
    return {
      summary: { kind: 'chat', chatSessionId: sessionId },
      source: { kind: 'chat', sessionId },
      promptContext: clipText(lines.join('\n'), SOURCE_CONTEXT_MAX_CHARS),
    };
  }

  private buildScopedChatTranscriptContext(
    messages: readonly ChatMessage[],
    throughMessageId?: string,
  ): string {
    let end = messages.length;
    if (throughMessageId !== undefined) {
      const index = messages.findIndex((message) => message.id === throughMessageId);
      if (index >= 0) end = index + 1;
    }
    const lines: string[] = [];
    let used = 0;
    for (let index = end - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || message.role !== 'learner' || message.status === 'stopped') continue;
      const raw = message.text;
      if (raw.trim().length === 0) continue;
      const text = stripNul(this.redact(raw));
      const label = 'Learner';
      const available = CHAT_TRANSCRIPT_MAX_CHARS - used - label.length - 3;
      if (available < 8) break;
      const clipped = clipText(text, available);
      const line = `${label}: ${clipped}`;
      if (line.length > CHAT_TRANSCRIPT_MAX_CHARS - used) break;
      lines.push(line);
      used += line.length + 1;
      if (used >= CHAT_TRANSCRIPT_MAX_CHARS) break;
    }
    lines.reverse();
    return clipText(lines.join('\n'), CHAT_TRANSCRIPT_MAX_CHARS);
  }

  private buildChatTranscriptContext(messages: readonly ChatMessage[]): string {
    const lines: string[] = [];
    let used = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message || message.role === 'study' || message.status === 'stopped') continue;
      const raw = message.text;
      if (raw.trim().length === 0) continue;
      const label = message.role === 'learner' ? 'User' : 'Assistant';
      const text = stripNul(this.redact(raw));
      const available = CHAT_TRANSCRIPT_MAX_CHARS - used - label.length - 3;
      if (available < 8) break;
      const clipped = clipText(text, available);
      const line = `${label}: ${clipped}`;
      if (line.length > CHAT_TRANSCRIPT_MAX_CHARS - used) break;
      lines.push(line);
      used += line.length + 1;
      if (used >= CHAT_TRANSCRIPT_MAX_CHARS) break;
    }
    lines.reverse();
    const joined = lines.join('\n');
    return clipText(joined, CHAT_TRANSCRIPT_MAX_CHARS);
  }

  private buildGraphContext(): string {
    const views = this.learning.conceptViews();
    if (views.length === 0) return 'Current learner graph: no concepts exist yet.';
    const header = 'Current learner graph (id, title, topic, prerequisites):\n';
    const parts: string[] = [header];
    let length = header.length;
    let included = 0;
    for (const view of views) {
      const id = clipText(stripNul(this.redact(view.id)), 128);
      const title = clipText(stripNul(this.redact(view.title)), 256);
      const topic = clipText(stripNul(this.redact(view.topic)), 64);
      const prerequisites = clipText(stripNul(this.redact(view.prerequisites.join(', '))), 1024);
      const line = `- id: ${JSON.stringify(id)} | title: ${JSON.stringify(title)} | topic: ${JSON.stringify(topic)} | prerequisites: [${prerequisites}]\n`;
      if (length + line.length + 128 > GRAPH_CONTEXT_MAX_CHARS) break;
      parts.push(line);
      length += line.length;
      included += 1;
    }
    const omitted = views.length - included;
    if (omitted > 0) {
      parts.push(`[${omitted} additional concepts omitted to keep context bounded]\n`);
    }
    return clipText(parts.join('').trimEnd(), GRAPH_CONTEXT_MAX_CHARS);
  }

  private buildInitialTaskRequest(
    row: ProgramGenerationRow,
    request: ProgramGenerationRequest,
    source: NormalizedSourceText,
    instruction: string | undefined,
    budget: TaskBudget,
    deadlineAt: string,
  ): TaskSubmitRequest {
    const messages: TaskMessage[] = [
      { role: 'system', content: this.systemPrompt() },
      { role: 'user', content: clipText(this.buildGraphContext(), LLM_MESSAGE_MAX_LENGTH) },
      { role: 'user', content: clipText(source.promptContext, LLM_MESSAGE_MAX_LENGTH) },
    ];
    if (instruction !== undefined) {
      messages.push({
        role: 'user',
        content: clipText(
          `Additional instructions from the learner:\n${instruction}`,
          LLM_MESSAGE_MAX_LENGTH,
        ),
      });
    }
    return {
      idempotencyKey: this.taskIdempotencyKey(row.id, 0),
      purpose: 'program-generation',
      messages,
      responseSchema: this.responseSchema(),
      budget: { ...budget },
      deadlineAt,
      ...(request.route !== undefined ? { route: request.route } : {}),
    };
  }

  private buildRepairMessages(
    previousTask: TaskRecord,
    diagnostics: readonly ProgramDiagnostic[],
  ): TaskMessage[] {
    const previousOutput = this.previousOutputText(previousTask);
    const lines = diagnostics.slice(0, MAX_REPAIR_DIAGNOSTICS).map((diagnostic) => {
      const path = clipText(diagnostic.path, MAX_DIAGNOSTIC_PATH_CHARS);
      const message = clipText(this.redact(diagnostic.message), MAX_ERROR_MESSAGE_CHARS);
      return `- ${path}: ${message} (${diagnostic.code})`;
    });
    const repairText = clipText(
      `The previous program document failed validation. Fix every diagnostic and return the corrected program document JSON only, with no markdown fences or prose.\n\nDiagnostics:\n${lines.join('\n')}`,
      LLM_MESSAGE_MAX_LENGTH,
    );
    return [
      ...previousTask.request.messages.map((message) => ({ ...message })),
      {
        role: 'assistant',
        content: clipText(previousOutput, PREVIOUS_OUTPUT_MAX_CHARS),
      },
      { role: 'user', content: repairText },
    ];
  }

  private previousOutputText(task: TaskRecord): string {
    const result = task.result;
    if (result === null) return '[previous output was empty]';
    let raw = result.text;
    if (result.structured !== undefined) {
      try {
        raw = JSON.stringify(result.structured);
      } catch {
        raw = result.text;
      }
    }
    const clean = stripNul(this.redact(raw));
    return clean.trim().length === 0 ? '[previous output was empty]' : clean;
  }

  private extractCandidate(
    task: TaskRecord,
  ): { ok: true; value: unknown } | { ok: false; message: string } {
    const result = task.result;
    if (result === null) {
      return { ok: false, message: 'Generation task returned no result' };
    }
    if (result.structured !== undefined) {
      return { ok: true, value: result.structured };
    }
    const parsed = parseStructuredJson(result.text);
    if (!parsed.ok) {
      return { ok: false, message: 'Generated program document is not valid JSON' };
    }
    return { ok: true, value: parsed.value };
  }

  private systemPrompt(): string {
    return [
      'You author Ophinion learning program documents as strict JSON.',
      'Return exactly one JSON object and nothing else: no markdown fences, commentary or trailing text.',
      'Shape: {"schemaVersion":1,"program":"<id>","concepts":[{"id":"<id>","title":"<title>","description":"<optional>","topic":"<topic>","prerequisites":["<concept-id>"]}]}.',
      'Rules: program matches ^[a-z][a-z0-9-]{0,63}$; concepts has 1 to 512 items; ids are unique nonblank strings up to 128 chars; titles are nonblank up to 256 chars; descriptions are optional up to 4096 chars; topics are nonblank up to 64 chars; prerequisites are unique ids that must exist in the same document, cannot self-reference and cannot form cycles.',
      'Unknown fields are rejected. Never include attempts, mastery, stage, schedule, plan or other learning evidence fields.',
      'The serialized document must be at most 512 KiB. Use the provided learner graph to decide whether to extend topics, refine existing concepts or add prerequisites; concepts absent from your document are preserved, never deleted.',
    ].join('\n');
  }

  private payloadHash(request: ProgramGenerationRequest): string {
    const source = request.source;
    let normalizedSource: Record<string, unknown>;
    if (source.kind === 'goal') {
      normalizedSource = { kind: 'goal', text: source.text };
    } else if (source.kind === 'material') {
      normalizedSource = { kind: 'material', text: source.text, title: source.title ?? null };
    } else {
      normalizedSource = { kind: 'chat', sessionId: source.sessionId };
    }
    const normalized = {
      source: normalizedSource,
      instruction: request.instruction ?? null,
      route: request.route
        ? {
            configId: request.route.configId,
            model: request.route.model,
            reasoningLevel: request.route.reasoningLevel ?? null,
          }
        : null,
      idempotencyKey: request.idempotencyKey,
      budget: request.budget
        ? {
            maxWallMs: request.budget.maxWallMs,
            maxInputTokens: request.budget.maxInputTokens ?? null,
            maxOutputTokens: request.budget.maxOutputTokens ?? null,
            maxCostUsd: request.budget.maxCostUsd ?? null,
          }
        : null,
      deadlineAt: request.deadlineAt ?? null,
    };
    return sha256Hex(canonicalJson(normalized));
  }

  private responseSchema(): JsonSchema {
    return programDocumentJsonSchema() as unknown as JsonSchema;
  }

  private taskIdempotencyKey(generationId: string, attempt: number): string {
    return `program-generation:${generationId}:${attempt}`;
  }

  private projectRow(row: ProgramGenerationRow): ProgramGenerationRecord {
    this.validateStoredRow(row);
    const source = this.sourceSummaryOfRow(row);
    const document = row.document_json === null ? undefined : this.documentOfRow(row);
    const diff = this.diffForRow(row, document);
    const diagnostics = row.diagnostics_json === null ? undefined : this.diagnosticsOfRow(row);
    const error =
      row.error_code === null
        ? undefined
        : {
            code: row.error_code,
            message: row.error_message ?? '',
            retryable: row.error_retryable === 1,
          };
    const record: ProgramGenerationRecord = {
      id: row.id,
      source,
      ...(row.instruction !== null ? { instruction: row.instruction } : {}),
      status: row.status as ProgramGenerationStatus,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      ...(document !== undefined ? { document } : {}),
      ...(row.digest !== null ? { digest: row.digest } : {}),
      ...(diff !== undefined ? { diff } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(row.task_id !== null ? { taskId: row.task_id } : {}),
      createdAt: msToIso(row.created_at),
      updatedAt: msToIso(row.updated_at),
      ...(row.finished_at !== null ? { finishedAt: msToIso(row.finished_at) } : {}),
      ...(row.applied_at !== null ? { appliedAt: msToIso(row.applied_at) } : {}),
      ...(row.rejected_at !== null ? { rejectedAt: msToIso(row.rejected_at) } : {}),
      ...(row.applied_sync_id !== null ? { appliedSyncId: row.applied_sync_id } : {}),
    };
    const checked = ProgramGenerationRecordSchema.safeParse(record);
    if (!checked.success) this.corrupt();
    return record;
  }

  private sourceSummaryOfRow(row: ProgramGenerationRow): ProgramGenerationSourceSummary {
    if (row.source_kind === 'goal') return { kind: 'goal' };
    if (row.source_kind === 'material') {
      return {
        kind: 'material',
        ...(row.source_title !== null ? { title: row.source_title } : {}),
      };
    }
    if (row.source_kind === 'chat') {
      return { kind: 'chat', chatSessionId: row.chat_session_id ?? '' };
    }
    this.corrupt();
  }

  private documentOfRow(row: ProgramGenerationRow): ProgramDocument {
    if (row.document_json === null) this.corrupt();
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.document_json);
    } catch {
      this.corrupt();
    }
    const validation = validateProgramDocument(parsed);
    if (!validation.ok) this.corrupt();
    const document = validation.document;
    if (row.digest === null || programDocumentDigest(document) !== row.digest) {
      this.corrupt();
    }
    return document;
  }

  private diffForRow(
    row: ProgramGenerationRow,
    document: ProgramDocument | undefined,
  ): ProgramDiff | undefined {
    if (row.status === 'applied') {
      if (row.applied_diff_json === null) this.corrupt();
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.applied_diff_json);
      } catch {
        this.corrupt();
      }
      const checked = ProgramDiffSchema.safeParse(parsed);
      if (!checked.success) this.corrupt();
      return parsed as ProgramDiff;
    }
    if (row.status === 'ready' && document !== undefined) {
      return diffProgramAgainstGraph(document, this.learning.conceptViews());
    }
    return undefined;
  }

  private diagnosticsOfRow(row: ProgramGenerationRow): ProgramDiagnostic[] {
    if (row.diagnostics_json === null) this.corrupt();
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.diagnostics_json);
    } catch {
      this.corrupt();
    }
    if (!Array.isArray(parsed) || parsed.length > 2048) this.corrupt();
    const diagnostics: ProgramDiagnostic[] = [];
    for (const entry of parsed) {
      const checked = ProgramDiagnosticSchema.safeParse(entry);
      if (!checked.success) this.corrupt();
      diagnostics.push(checked.data);
    }
    return diagnostics;
  }

  private validateStoredRow(row: ProgramGenerationRow): void {
    this.validateStoredStrings(row);
    this.validateStoredCore(row);
    this.validateStoredSource(row);
    this.validateStoredTutorFields(row);
    this.validateStoredCounts(row);
    this.validateStoredTimestamps(row);
    this.validateStoredLifecycle(row);
    this.validateStoredDocument(row);
    this.validateStoredError(row);
    if (row.status === 'applied' && row.applied_diff_json !== null) {
      this.validateAppliedDiff(row.applied_diff_json);
    }
  }

  private validateStoredStrings(row: ProgramGenerationRow): void {
    const values: Array<unknown> = [
      row.id,
      row.caller_id,
      row.idempotency_key,
      row.payload_hash,
      row.chat_session_id,
      row.source_title,
      row.instruction,
      row.document_json,
      row.digest,
      row.diagnostics_json,
      row.error_code,
      row.error_message,
      row.applied_diff_json,

      row.route_json,
      row.offer_session_id,
      row.offer_message_id,
      row.parent_generation_id,
    ];
    for (const value of values) {
      if (typeof value === 'string' && value.includes('\u0000')) this.corrupt();
    }
  }

  private validateStoredCore(row: ProgramGenerationRow): void {
    if (!this.isValidId(row.id)) this.corrupt();
    if (!this.isNonBlankString(row.caller_id)) this.corrupt();
    if (!this.isNonBlankString(row.idempotency_key)) this.corrupt();
    if (typeof row.payload_hash !== 'string') this.corrupt();
    if (!/^[0-9a-f]{64}$/.test(row.payload_hash)) this.corrupt();
    if (!isGenerationStatus(row.status)) this.corrupt();
    if (!this.isValidInstruction(row.instruction)) this.corrupt();
    if (row.task_id !== null && !this.isValidId(row.task_id)) this.corrupt();
  }

  private validateStoredTutorFields(row: ProgramGenerationRow): void {
    if ((row.offer_session_id === null) !== (row.offer_message_id === null)) this.corrupt();
    if (row.offer_session_id !== null && !this.isValidId(row.offer_session_id)) this.corrupt();
    if (row.offer_message_id !== null && !this.isValidId(row.offer_message_id)) this.corrupt();
    if (row.parent_generation_id !== null && !this.isValidId(row.parent_generation_id)) {
      this.corrupt();
    }
    if (row.route_json !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.route_json);
      } catch {
        this.corrupt();
      }
      if (!TaskRouteSchema.safeParse(parsed).success) this.corrupt();
    }
  }

  private validateStoredSource(row: ProgramGenerationRow): void {
    if (row.source_kind === 'goal') {
      if (row.chat_session_id !== null || row.source_title !== null) this.corrupt();
    } else if (row.source_kind === 'material') {
      if (row.chat_session_id !== null) this.corrupt();
      if (row.source_title !== null && !this.isValidTitle(row.source_title)) this.corrupt();
    } else if (row.source_kind === 'chat') {
      if (row.source_title !== null) this.corrupt();
      if (row.chat_session_id === null || !this.isValidId(row.chat_session_id)) this.corrupt();
    } else {
      this.corrupt();
    }
  }

  private validateStoredCounts(row: ProgramGenerationRow): void {
    if (!this.isValidAttempts(row.attempts, 0, PROGRAM_GENERATION_MAX_ATTEMPTS)) {
      this.corrupt();
    }
    if (!this.isValidAttempts(row.max_attempts, 1, PROGRAM_GENERATION_MAX_ATTEMPTS)) {
      this.corrupt();
    }
    if (row.attempts > row.max_attempts) this.corrupt();
  }

  private validateStoredTimestamps(row: ProgramGenerationRow): void {
    if (!this.isValidMs(row.created_at) || !this.isValidMs(row.updated_at)) this.corrupt();
    for (const field of [row.finished_at, row.applied_at, row.rejected_at]) {
      if (field !== null && !this.isValidMs(field)) this.corrupt();
    }
    if (row.applied_sync_id !== null) {
      if (!Number.isSafeInteger(row.applied_sync_id) || row.applied_sync_id < 0) this.corrupt();
    }
    const terminal = isTerminalStatus(row.status as ProgramGenerationStatus);
    if (terminal && row.finished_at === null) this.corrupt();
    if (!terminal && row.finished_at !== null) this.corrupt();
  }

  private validateStoredLifecycle(row: ProgramGenerationRow): void {
    const status = row.status as ProgramGenerationStatus;
    if (status === 'applied') {
      if (row.applied_at === null) this.corrupt();
      if (row.applied_sync_id === null) this.corrupt();
      if (row.applied_diff_json === null) this.corrupt();
      if (row.rejected_at !== null) this.corrupt();
    } else if (this.hasAppliedState(row)) {
      this.corrupt();
    }
    if (status === 'rejected') {
      if (row.rejected_at === null) this.corrupt();
    } else if (row.rejected_at !== null) {
      this.corrupt();
    }
  }

  private hasAppliedState(row: ProgramGenerationRow): boolean {
    return (
      row.applied_at !== null || row.applied_sync_id !== null || row.applied_diff_json !== null
    );
  }

  private validateStoredDocument(row: ProgramGenerationRow): void {
    const status = row.status as ProgramGenerationStatus;
    const hasDocument = row.document_json !== null;
    if (hasDocument !== (row.digest !== null)) this.corrupt();
    const needsDocument = status === 'ready' || status === 'applied' || status === 'rejected';
    if (needsDocument !== hasDocument) this.corrupt();
    if (row.digest !== null && !/^[0-9a-f]{64}$/.test(row.digest)) this.corrupt();
    if (row.document_json !== null) this.documentOfRow(row);
    if (row.diagnostics_json !== null) this.diagnosticsOfRow(row);
  }

  private validateStoredError(row: ProgramGenerationRow): void {
    if (row.error_code === null) {
      if (row.error_message !== null || row.error_retryable !== null) this.corrupt();
      return;
    }
    if (!this.isValidErrorCode(row.error_code)) this.corrupt();
    if (!this.isValidErrorMessage(row.error_message)) this.corrupt();
    if (row.error_retryable !== 0 && row.error_retryable !== 1) this.corrupt();
  }

  private validateAppliedDiff(value: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      this.corrupt();
    }
    if (!ProgramDiffSchema.safeParse(parsed).success) this.corrupt();
  }

  private isNonBlankString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
  }

  private isValidInstruction(value: string | null): boolean {
    if (value === null) return true;
    return value.trim().length > 0 && value.length <= PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH;
  }

  private isValidAttempts(value: number, min: number, max: number): boolean {
    return Number.isSafeInteger(value) && value >= min && value <= max;
  }

  private isValidErrorCode(value: string | null): boolean {
    return (
      this.isNonBlankString(value) && value.length <= MAX_ERROR_CODE_CHARS && !hasControlChar(value)
    );
  }

  private isValidErrorMessage(value: string | null): boolean {
    return this.isNonBlankString(value) && value.length <= MAX_ERROR_MESSAGE_CHARS;
  }

  private isValidId(value: string): boolean {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 128 &&
      value.trim().length > 0 &&
      !hasControlChar(value)
    );
  }

  private isValidTitle(value: string): boolean {
    return (
      typeof value === 'string' &&
      value.length > 0 &&
      value.length <= PROGRAM_GENERATION_TITLE_MAX_LENGTH &&
      value.trim().length > 0 &&
      !hasControlChar(value)
    );
  }

  private isValidMs(value: unknown): value is number {
    return (
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_MS
    );
  }

  private sanitizeDiagnostics(raw: readonly ProgramDiagnostic[]): ProgramDiagnostic[] {
    const result: ProgramDiagnostic[] = [];
    for (const entry of raw.slice(0, MAX_STORED_DIAGNOSTICS)) {
      const message = this.boundMessage(entry.message, 'Program document validation failed');
      const path = this.boundPath(entry.path);
      const conceptId =
        entry.conceptId === undefined
          ? undefined
          : stripControlChars(entry.conceptId).slice(0, 128);
      const cleanConceptId =
        conceptId !== undefined && conceptId.trim().length > 0 ? conceptId : undefined;
      result.push({
        code: entry.code,
        message,
        path,
        ...(cleanConceptId !== undefined ? { conceptId: cleanConceptId } : {}),
      });
    }
    if (result.length === 0) {
      return [
        {
          code: PROGRAM_DIAGNOSTIC_CODES.invalidDocument,
          path: '$',
          message: 'Program document failed validation',
        },
      ];
    }
    return result;
  }

  private boundPath(value: string): string {
    const clean = stripNul(value).trim();
    if (clean.length === 0) return '$';
    return clipText(clean, MAX_DIAGNOSTIC_PATH_CHARS);
  }

  private boundMessage(value: string, fallback: string): string {
    const redacted = stripNul(this.redact(value)).replace(/\s+/g, ' ').trim();
    if (redacted.length === 0) return fallback;
    return clipText(redacted, MAX_ERROR_MESSAGE_CHARS);
  }

  private boundInstruction(value: string): string {
    const clean = stripNul(this.redact(value));
    if (clean.trim().length === 0) {
      throw new GatewayError({
        code: 'invalid_request',
        message: 'Invalid program generation request',
      });
    }
    return clipText(clean, PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH);
  }

  private safeError(error: unknown): SafeError {
    if (error instanceof GatewayError) {
      return {
        code: this.boundErrorCode(error.code),
        message: this.boundMessage(error.message, 'Program generation failed'),
        retryable: error.retryable,
      };
    }
    const envelope = toGatewayErrorEnvelope(error);
    return {
      code: this.boundErrorCode(envelope.code),
      message: this.boundMessage(envelope.message, 'Program generation failed'),
      retryable: envelope.retryable,
    };
  }

  private taskError(task: TaskRecord): SafeError {
    const envelope = task.error;
    if (envelope === null) {
      return {
        code: 'llm_unavailable',
        message: 'Program generation task failed',
        retryable: false,
      };
    }
    return {
      code: this.boundErrorCode(envelope.code),
      message: this.boundMessage(envelope.message, 'Program generation task failed'),
      retryable: envelope.retryable,
    };
  }

  private boundErrorCode(code: string): string {
    const clean = stripControlChars(code).trim();
    if (clean.length === 0) return 'internal';
    return clipText(clean, MAX_ERROR_CODE_CHARS);
  }

  private mapSyncFailure(error: {
    code: string;
    message: string;
    domainCode?: string;
    details?: SyncDetailRecord;
  }): GatewayError {
    const code = syncCodeToLlmCode(error.code);
    const message = this.boundMessage(error.message, 'Program apply was refused');
    const domainCode =
      error.domainCode === undefined
        ? undefined
        : stripControlChars(error.domainCode).slice(0, 128);
    const details = boundedSyncDetails(error.details, (text) => this.redact(text));
    return new GatewayError({
      code,
      message,
      retryable: false,
      ...(domainCode !== undefined && domainCode.length > 0 ? { domainCode } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }

  private failRow(
    row: ProgramGenerationRow,
    code: string,
    message: string,
    retryable: boolean,
  ): ProgramGenerationRow {
    const nowMs = this.clockNow();
    row.status = 'failed';
    row.finished_at = nowMs;
    row.updated_at = nowMs;
    row.error_code = this.boundErrorCode(code);
    row.error_message = this.boundMessage(message, 'Program generation failed');
    row.error_retryable = retryable ? 1 : 0;
    row.document_json = null;
    row.digest = null;
    row.applied_diff_json = null;
    this.persistMutable(row);
    return row;
  }

  private taskFinishedMs(task: TaskRecord): number | undefined {
    if (task.finishedAt === undefined || task.finishedAt === null) return undefined;
    const parsed = Date.parse(task.finishedAt);
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    return Math.floor(parsed);
  }

  private columns(): string {
    return [
      'id',
      'caller_id',
      'idempotency_key',
      'payload_hash',
      'source_kind',
      'chat_session_id',
      'source_title',
      'instruction',
      'status',
      'task_id',
      'attempts',
      'max_attempts',
      'document_json',
      'digest',
      'diagnostics_json',
      'error_code',
      'error_message',
      'error_retryable',
      'applied_diff_json',
      'created_at',
      'updated_at',
      'finished_at',
      'applied_at',
      'rejected_at',
      'applied_sync_id',
      'route_json',
      'offer_session_id',
      'offer_message_id',
      'parent_generation_id',
    ].join(', ');
  }

  private loadRow(callerId: string, generationId: string): ProgramGenerationRow | undefined {
    return this.database.read((sql) =>
      sql.get<ProgramGenerationRow>(
        `SELECT ${this.columns()} FROM program_generations WHERE id = ? AND caller_id = ?`,
        generationId,
        callerId,
      ),
    );
  }

  private loadRowById(generationId: string): ProgramGenerationRow | undefined {
    return this.database.read((sql) =>
      sql.get<ProgramGenerationRow>(
        `SELECT ${this.columns()} FROM program_generations WHERE id = ?`,
        generationId,
      ),
    );
  }

  private requireRow(callerId: string, generationId: string): ProgramGenerationRow {
    const row = this.loadRow(callerId, generationId);
    if (row === undefined) {
      throw new GatewayError({
        code: 'not_found',
        message: 'Program generation was not found',
      });
    }
    return row;
  }

  private findRowByIdempotencyKey(
    callerId: string,
    idempotencyKey: string,
  ): ProgramGenerationRow | undefined {
    return this.database.read((sql) =>
      sql.get<ProgramGenerationRow>(
        `SELECT ${this.columns()} FROM program_generations
         WHERE caller_id = ? AND idempotency_key = ?`,
        callerId,
        idempotencyKey,
      ),
    );
  }

  private insertRow(row: ProgramGenerationRow): void {
    this.assertRowStorable(row);
    this.database.write((sql) => {
      sql.run(
        `INSERT INTO program_generations (
          id, caller_id, idempotency_key, payload_hash, source_kind, chat_session_id,
          source_title, instruction, status, task_id, attempts, max_attempts,
          document_json, digest, diagnostics_json, error_code, error_message,
          error_retryable, applied_diff_json, created_at, updated_at, finished_at,
          applied_at, rejected_at, applied_sync_id, route_json,
          offer_session_id, offer_message_id, parent_generation_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.caller_id,
        row.idempotency_key,
        row.payload_hash,
        row.source_kind,
        row.chat_session_id,
        row.source_title,
        row.instruction,
        row.status,
        row.task_id,
        row.attempts,
        row.max_attempts,
        row.document_json,
        row.digest,
        row.diagnostics_json,
        row.error_code,
        row.error_message,
        row.error_retryable,
        row.applied_diff_json,
        row.created_at,
        row.updated_at,
        row.finished_at,
        row.applied_at,
        row.rejected_at,
        row.applied_sync_id,
        row.route_json,
        row.offer_session_id,
        row.offer_message_id,
        row.parent_generation_id,
      );
    });
  }

  private persistMutable(row: ProgramGenerationRow): void {
    this.assertRowStorable(row);
    const result = this.database.write((sql) =>
      sql.run(
        `UPDATE program_generations SET
          task_id = ?,
          attempts = ?,
          status = ?,
          document_json = ?,
          digest = ?,
          diagnostics_json = ?,
          error_code = ?,
          error_message = ?,
          error_retryable = ?,
          applied_diff_json = ?,
          updated_at = ?,
          finished_at = ?,
          applied_at = ?,
          rejected_at = ?,
          applied_sync_id = ?
        WHERE id = ?`,
        row.task_id,
        row.attempts,
        row.status,
        row.document_json,
        row.digest,
        row.diagnostics_json,
        row.error_code,
        row.error_message,
        row.error_retryable,
        row.applied_diff_json,
        row.updated_at,
        row.finished_at,
        row.applied_at,
        row.rejected_at,
        row.applied_sync_id,
        row.id,
      ),
    );
    if (result.changes !== 1) {
      throw new GatewayError({ code: 'internal', message: CORRUPT_RECORD_MESSAGE });
    }
  }

  private assertRowStorable(row: ProgramGenerationRow): void {
    const values: Array<unknown> = [
      row.id,
      row.caller_id,
      row.idempotency_key,
      row.payload_hash,
      row.chat_session_id,
      row.source_title,
      row.instruction,
      row.document_json,
      row.digest,
      row.diagnostics_json,
      row.error_code,
      row.error_message,
      row.applied_diff_json,

      row.route_json,
      row.offer_session_id,
      row.offer_message_id,
      row.parent_generation_id,
    ];
    for (const value of values) this.assertNoNul(value);
  }

  private assertNoNul(value: unknown): void {
    if (typeof value === 'string' && value.includes('\u0000')) {
      throw new Error('Program generation text contains a NUL character');
    }
  }

  private redact(text: string): string {
    return this.chat.taskContent.redactText(text);
  }

  private clockNow(): number {
    const value = this.now();
    if (!Number.isFinite(value)) {
      throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
    }
    return Math.max(0, Math.floor(value));
  }

  private nextId(): string {
    const value = this.idFactory();
    if (!this.isValidId(value)) {
      throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
    }
    return value;
  }

  private corrupt(): never {
    const error = new GatewayError({ code: 'internal', message: CORRUPT_RECORD_MESSAGE });
    this.reportError(error, 'project');
    throw error;
  }

  private report(error: unknown, context: string): void {
    try {
      this.reportError(error, `program-generation:${context}`);
    } catch {
      // Reporting must not replace the operation outcome.
    }
  }

  private async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => gate);
    this.locks.set(key, queued);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.locks.get(key) === queued) this.locks.delete(key);
    }
  }

  private generationLockKey(generationId: string): string {
    return `generation:${generationId}`;
  }

  private submitLockKey(callerId: string, idempotencyKey: string): string {
    return `submit:${callerId}\u0000${idempotencyKey}`;
  }

  private async guard<T>(context: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      if (error instanceof ChatStoreError) {
        throw new GatewayError({
          code: error.code,
          message:
            error.code === 'not_found'
              ? 'Chat session was not found'
              : 'Chat session could not be read',
          retryable: false,
        });
      }
      this.report(error, context);
      throw new GatewayError({ code: 'internal', message: INTERNAL_MESSAGE });
    }
  }
}
