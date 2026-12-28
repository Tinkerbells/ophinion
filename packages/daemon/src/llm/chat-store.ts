import { createHash, randomUUID } from 'node:crypto';
import {
  CHAT_SESSIONS_PAGE_LIMIT_DEFAULT,
  CHAT_SESSIONS_PAGE_LIMIT_MAX,
  CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT,
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  ChatMessageSchema,
  ChatSessionDeleteSchema,
  ChatSessionForkSchema,
  ChatSessionSummarySchema,
  ChatSessionUpdateSchema,
  ChatTurnSchema,
  LLM_LABEL_MAX_LENGTH,
  LLM_MESSAGES_MAX_COUNT,
  LLM_MESSAGE_MAX_LENGTH,
  STUDY_OPERATION_ID_MAX_LENGTH,
  STUDY_STEP_PROMPT_MAX_LENGTH,
  TutorEffectSchema,
  TutorProgramSchema,
  learningDocumentText,
  type ChatMessage,
  type ChatSessionFork,
  type ChatSessionSummary,
  type ChatSessionUpdate,
  type ChatSessionsSnapshot,
  type ChatStudyMessage,
  type ChatTextMessage,
  type ChatTranscriptSnapshot,
  type ChatTurn,
  type ExercisePin,
  type StudyStep,
  type TaskMessage,
  type TutorEffect,
  type TutorProgram,
} from '@ophinion/protocol/llm';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import type { DaemonDatabase, ReadSql, WriteSql } from '../database/index.js';
import { boundedText, jsonBytes, PAGE_BYTES, prefix, title } from './chat-store-bounds.js';
import {
  maskTestHistoryStep,
  normalizeStudyStep,
  redactWithdrawnStep,
  sameExerciseActivity,
  sameImmutableStudyFields,
  sameSelection,
  sameStudySnapshot,
  studyMessage,
  studyStepFromRow,
} from './study-store.js';

export { chatSessionsModule } from './chat-schema.js';
export { maskTestHistoryStep, redactWithdrawnStep } from './study-store.js';

type ErrorCode = 'conflict' | 'not_found' | 'internal' | 'invalid_request';

export class ChatStoreError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ChatStoreError';
  }
}

export interface TutorCommit {
  effect: TutorEffect;
  step?: StudyStep;
}

export interface TutorOffer {
  goal: string;
  modelId: string;
  reasoningLevel?: string;
  turnId: string;
}

export interface TutorConceptFeedback {
  stepId: string;
  stepRevision: number;
  outcome: 'partial' | 'incorrect';
  rationale: string;
  misconception?: string;
  assisted: boolean;
}

export interface CommitInput {
  chat: ChatTurn;
  learnerText: string;
  assistantText: string;
  stopped: boolean;
  reasoningLevel?: string;
  contextUsedTokens?: number;
  tutor?: TutorCommit;
}

export interface CommitResult {
  session: ChatSessionSummary;
  messages: ChatTextMessage[];
  inserted: boolean;
  study?: StudySaveResult;
}

export interface StudySelection {
  modelId?: string;
  reasoningLevel?: string;
}

export interface StudySaveResult {
  session: ChatSessionSummary;
  message: ChatStudyMessage;
}

interface Session {
  summary: ChatSessionSummary;
  nextSeq: number;
}

interface SessionSeed {
  sessionId: string;
  modelId?: string;
  reasoningLevel?: string;
  goal?: string | null;
}

interface StudyCard {
  step: StudyStep;
  seq: number;
  turnId: string;
  createdAt: number;
}

interface StudyOperationRow {
  stepId: string;
  revision: number;
  binding?: string;
  reviewConsentId?: string;
}

type Row = Record<string, unknown>;

const OPERATION_BINDING_MAX_LENGTH = 128 * 1024;
const TUTOR_HISTORY_LIMIT = 64;

const SESSION_COLUMNS = `id, title, model_id AS modelId, reasoning_level AS reasoningLevel, goal,
  context_used_tokens AS contextUsedTokens, created_at AS createdAt, updated_at AS updatedAt,
  last_activity_at AS lastActivityAt, next_seq AS nextSeq,
  (SELECT s.id FROM chat_study_steps AS s
    WHERE s.session_id = chat_sessions.id AND s.read_only = 0
      AND s.phase NOT IN ('completed', 'skipped')
    ORDER BY s.updated_at DESC, s.id LIMIT 1) AS activeStepId`;
const MESSAGE_COLUMNS = `m.id, m.turn_id AS turnId, m.seq, m.role, m.text, m.status,
  m.created_at AS createdAt, m.truncated`;
const TUTOR_EFFECT_COLUMNS = `e.effect AS tutorEffect, e.kind AS tutorKind,
  e.step_id AS tutorStepId`;
const STUDY_COLUMNS = `id, session_id AS sessionId, concept_id AS conceptId,
  concept_version AS conceptVersion, title, topic, prompt, mode, reason, phase, revision,
  answer, revealed, reference, outcome, sync_id AS syncId, read_only AS readOnly,
  tutor_request AS tutorRequest, selection, exercise`;

interface AnswerBinding {
  stepId: string;
  revision: number;
  answer: string;
  reviewModelId?: string;
  selection?: string[];
}

function validBindingReviewModelId(valueLength: number, reviewModelId: unknown): boolean {
  if (valueLength === 5) return true;
  if (typeof reviewModelId === 'string') return reviewModelId.length > 0;
  return valueLength === 7 && reviewModelId === null;
}

function validBindingSelection(valueLength: number, selection: unknown): selection is string[] {
  if (valueLength !== 7) return true;
  return Array.isArray(selection) && selection.every((entry) => typeof entry === 'string');
}

function parseAnswerBinding(binding: string | undefined): AnswerBinding | undefined {
  if (binding === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(binding);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || value.length < 5 || value.length > 7) return undefined;
  const [kind, stepId, revision, answer, outcome, reviewModelId, selection] = value;
  if (
    kind !== 'answer' ||
    typeof stepId !== 'string' ||
    stepId.length === 0 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof answer !== 'string' ||
    outcome !== null ||
    !validBindingReviewModelId(value.length, reviewModelId) ||
    !validBindingSelection(value.length, selection)
  )
    return undefined;
  return {
    stepId,
    revision,
    answer,
    ...(typeof reviewModelId === 'string' ? { reviewModelId } : {}),
    ...(value.length === 7 ? { selection } : {}),
  };
}

function invalid(message = 'Invalid chat session request.'): never {
  throw new ChatStoreError('invalid_request', message);
}

function malformed(): never {
  throw new ChatStoreError('internal', 'Saved chat data is unreadable.');
}

function conflict(message = 'This chat identifier is already in use.'): never {
  throw new ChatStoreError('conflict', message);
}

function storage<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ChatStoreError) throw error;
    throw new ChatStoreError('internal', 'Chat storage is unavailable.', { cause: error });
  }
}

function stableText(value: unknown): boolean {
  return typeof value !== 'string' || (!value.includes('\0') && !/[\ud800-\udfff]/u.test(value));
}

function validateId(sessionId: string): void {
  if (!ChatSessionDeleteSchema.safeParse({ sessionId }).success || !stableText(sessionId))
    invalid();
}

function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function validateOperationId(operationId: string): void {
  if (
    typeof operationId !== 'string' ||
    operationId.length === 0 ||
    operationId.length > STUDY_OPERATION_ID_MAX_LENGTH ||
    !operationId.trim() ||
    containsControlChar(operationId) ||
    !stableText(operationId)
  )
    invalid('Invalid study operation identifier.');
}

function validateBinding(binding: string | undefined): void {
  if (binding === undefined) return;
  if (
    typeof binding !== 'string' ||
    binding.length > OPERATION_BINDING_MAX_LENGTH ||
    !stableText(binding)
  )
    invalid('Invalid study operation binding.');
}

function validateSelection(selection: StudySelection | undefined): void {
  if (selection === undefined) return;
  if (
    typeof selection !== 'object' ||
    selection === null ||
    !Object.keys(selection).every((key) => key === 'modelId' || key === 'reasoningLevel')
  )
    invalid();
  if (selection.modelId !== undefined) {
    if (
      !ChatSessionUpdateSchema.safeParse({
        sessionId: 'selection',
        modelId: selection.modelId,
        ...(selection.reasoningLevel === undefined
          ? {}
          : { reasoningLevel: selection.reasoningLevel }),
      }).success ||
      !stableText(selection.modelId)
    )
      invalid();
  } else if (selection.reasoningLevel !== undefined) {
    if (
      typeof selection.reasoningLevel !== 'string' ||
      !selection.reasoningLevel.trim() ||
      selection.reasoningLevel.length > LLM_LABEL_MAX_LENGTH ||
      !stableText(selection.reasoningLevel)
    )
      invalid();
  }
}

function stableNested(value: unknown): boolean {
  if (typeof value === 'string') return stableText(value);
  if (Array.isArray(value)) return value.every(stableNested);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).every(stableNested);
  }
  return true;
}

function validateTurn(chat: ChatTurn): void {
  if (!ChatTurnSchema.safeParse(chat).success || !stableNested(chat)) invalid();
}

function isActiveStudyPhase(phase: StudyStep['phase']): boolean {
  return phase !== 'completed' && phase !== 'skipped';
}

function tutorEffectStrings(effect: TutorEffect): string[] {
  switch (effect.kind) {
    case 'program':
      return [effect.goal];
    case 'present':
      return [
        effect.stepId,
        effect.text,
        ...(effect.example === undefined ? [] : [effect.example]),
        ...(effect.question === undefined ? [] : [effect.question]),
      ];
    case 'assessment':
      return [
        effect.stepId,
        effect.rationale,
        ...(effect.misconception === undefined ? [] : [effect.misconception]),
      ];
  }
}

function validatedTutorEffect(effect: TutorEffect): TutorEffect {
  const parsed = TutorEffectSchema.safeParse(effect);
  if (!parsed.success) invalid('Invalid tutor effect.');
  const value = parsed.data;
  for (const text of tutorEffectStrings(value)) {
    if (!stableText(text)) invalid('Invalid tutor effect.');
  }
  return value;
}

function parseTutorEffect(raw: unknown): TutorEffect {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) malformed();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    malformed();
  }
  const result = TutorEffectSchema.safeParse(value);
  if (!result.success) malformed();
  return result.data;
}

function rowTutorEffect(row: Row): TutorEffect | undefined {
  const raw = row.tutorEffect;
  if (raw === null || raw === undefined) return undefined;
  const effect = parseTutorEffect(raw);
  if (row.tutorKind !== null && row.tutorKind !== undefined && row.tutorKind !== effect.kind)
    malformed();
  if (effect.kind === 'program') {
    if (row.tutorStepId !== null && row.tutorStepId !== undefined) malformed();
  } else if (row.tutorStepId !== effect.stepId) malformed();
  return effect;
}

function tutorEffectFromTableRow(row: Row): TutorEffect {
  const effect = parseTutorEffect(row.tutorEffect ?? row.effect);
  const kind = row.tutorKind ?? row.kind;
  if (kind !== null && kind !== undefined && kind !== effect.kind) malformed();
  const stepId = row.tutorStepId ?? row.stepId;
  if (effect.kind === 'program') {
    if (stepId !== null && stepId !== undefined) malformed();
  } else if (stepId !== effect.stepId) malformed();
  return effect;
}

function tutorStepOperationId(turnId: string): string {
  return `tutor-${createHash('sha256').update(turnId).digest('hex').slice(0, 32)}`;
}

function iso(ms: unknown): string | undefined {
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0 || ms > 8.64e15)
    return undefined;
  return new Date(ms).toISOString();
}

function sessionRow(row: Row): Session | undefined {
  const nextSeq = row.nextSeq;
  if (typeof nextSeq !== 'number' || !Number.isSafeInteger(nextSeq) || nextSeq < 2)
    return undefined;
  const result = ChatSessionSummarySchema.safeParse({
    id: row.id,
    title: row.title,
    ...(row.modelId === null || row.modelId === undefined ? {} : { modelId: row.modelId }),
    ...(row.reasoningLevel === null ? {} : { reasoningLevel: row.reasoningLevel }),
    ...(row.goal === null ? {} : { goal: row.goal }),
    ...(row.contextUsedTokens === null ? {} : { contextUsedTokens: row.contextUsedTokens }),
    ...(row.activeStepId === null || row.activeStepId === undefined
      ? {}
      : { activeStepId: row.activeStepId }),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    lastActivityAt: iso(row.lastActivityAt),
    busy: false,
  });
  if (!result.success) return undefined;
  const summary = result.data;
  if (summary.createdAt > summary.updatedAt || summary.updatedAt > summary.lastActivityAt)
    return undefined;
  return { summary, nextSeq };
}

function findSession(sql: ReadSql, id: string): Session | undefined {
  const row = sql.get(`SELECT ${SESSION_COLUMNS} FROM chat_sessions WHERE id = ?`, id);
  if (row === undefined) return undefined;
  return sessionRow(row) ?? malformed();
}

function requireSession(sql: ReadSql, id: string): Session {
  const session = findSession(sql, id);
  if (!session) throw new ChatStoreError('not_found', 'Chat session not found.');
  return session;
}

function messageRow(row: Row): ChatTextMessage {
  if (row.truncated !== 0 && row.truncated !== 1) malformed();
  const tutor = rowTutorEffect(row);
  const result = ChatMessageSchema.safeParse({
    id: row.id,
    turnId: row.turnId,
    seq: row.seq,
    role: row.role,
    text: row.text,
    ...(row.status === null ? {} : { status: row.status }),
    createdAt: iso(row.createdAt),
    ...(row.truncated ? { truncated: true } : {}),
    ...(tutor === undefined ? {} : { tutor }),
  });
  if (!result.success || result.data.seq < 1) malformed();
  if (result.data.role === 'study') malformed();
  if (result.data.truncated && !result.data.text.endsWith('[truncated]')) malformed();
  return result.data;
}

function readStudyCard(sql: ReadSql, sessionId: string, stepId: string): StudyCard | undefined {
  const row = sql.get(
    `SELECT ${STUDY_COLUMNS}, seq, turn_id AS turnId, created_at AS createdAt
    FROM chat_study_steps WHERE session_id = ? AND id = ?`,
    sessionId,
    stepId,
  );
  if (!row) return undefined;
  const step = studyStepFromRow(row, sessionId) ?? malformed();
  if (
    typeof row.seq !== 'number' ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 1 ||
    typeof row.turnId !== 'string' ||
    typeof row.createdAt !== 'number'
  )
    malformed();
  return { step, seq: row.seq, turnId: row.turnId, createdAt: row.createdAt };
}

function studyCardMessage(card: StudyCard): ChatStudyMessage {
  const createdAt = iso(card.createdAt);
  if (createdAt === undefined) malformed();
  const message = studyMessage(card.step, {
    id: card.step.id,
    turnId: card.turnId,
    seq: card.seq,
    createdAt,
  });
  return message ?? malformed();
}

function activeStudyStepRow(sql: ReadSql, sessionId: string): StudyStep | undefined {
  const row = sql.get(
    `SELECT ${STUDY_COLUMNS} FROM chat_study_steps
    WHERE session_id = ? AND read_only = 0 AND phase NOT IN ('completed', 'skipped')
    ORDER BY updated_at DESC, id LIMIT 1`,
    sessionId,
  );
  if (!row) return undefined;
  return studyStepFromRow(row, sessionId) ?? malformed();
}

function readOperation(
  sql: ReadSql,
  sessionId: string,
  operationId: string,
): StudyOperationRow | undefined {
  const row = sql.get(
    `SELECT step_id AS stepId, revision, binding, review_consent_id AS reviewConsentId FROM chat_study_operations
    WHERE session_id = ? AND operation_id = ?`,
    sessionId,
    operationId,
  );
  if (!row) return undefined;
  if (
    typeof row.stepId !== 'string' ||
    typeof row.revision !== 'number' ||
    !Number.isSafeInteger(row.revision) ||
    row.revision < 0 ||
    (row.binding !== null && row.binding !== undefined && typeof row.binding !== 'string')
  )
    malformed();
  const binding =
    row.binding === null || row.binding === undefined ? undefined : (row.binding as string);
  const reviewConsentId = row.reviewConsentId ?? undefined;
  if (reviewConsentId !== undefined && typeof reviewConsentId !== 'string') malformed();
  return { stepId: row.stepId, revision: row.revision, binding, reviewConsentId };
}

interface ResponseClaim {
  turnId: string;
}

function readResponseClaim(
  sql: ReadSql,
  sessionId: string,
  operationId: string,
): ResponseClaim | undefined {
  const row = sql.get(
    `SELECT turn_id AS turnId FROM chat_tutor_response_claims
    WHERE session_id = ? AND operation_id = ?`,
    sessionId,
    operationId,
  );
  if (!row) return undefined;
  if (typeof row.turnId !== 'string' || row.turnId.length === 0) malformed();
  return { turnId: row.turnId };
}

function readResponseTurnClaim(
  sql: ReadSql,
  sessionId: string,
  turnId: string,
): string | undefined {
  const row = sql.get(
    `SELECT operation_id AS operationId FROM chat_tutor_response_claims
    WHERE session_id = ? AND turn_id = ?`,
    sessionId,
    turnId,
  );
  if (!row) return undefined;
  if (typeof row.operationId !== 'string' || row.operationId.length === 0) malformed();
  return row.operationId;
}

interface ResponseTutor {
  stepId: string;
  revision: number;
  operationId: string;
}

function requireResponseTutor(chat: ChatTurn): ResponseTutor {
  const tutor = chat.tutor;
  if (tutor === undefined || tutor.intent !== 'response')
    invalid('Only response tutor turns can claim feedback.');
  const { stepId, revision, operationId } = tutor;
  if (stepId === undefined || revision === undefined || operationId === undefined)
    invalid('Only response tutor turns can claim feedback.');
  return { stepId, revision, operationId };
}

function requireResponseStep(
  sql: WriteSql,
  chat: ChatTurn,
  session: Session,
  tutor: ResponseTutor,
): StudyStep {
  if (session.summary.activeStepId !== tutor.stepId)
    conflict('The tutor response does not match the active study step.');
  const card = readStudyCard(sql, chat.sessionId, tutor.stepId);
  if (!card || card.step.readOnly === true || !isActiveStudyPhase(card.step.phase))
    conflict('The tutor response does not match the active study step.');
  const step = card.step;
  if (step.revision !== tutor.revision)
    conflict('The tutor response does not match the current study step revision.');
  if (step.answer === undefined) conflict('The tutor response requires a saved study answer.');
  const snapshot = readRevisionSnapshot(sql, chat.sessionId, step.id, step.revision);
  if (!snapshot) malformed();
  if (!sameStudySnapshot(snapshot, step) || snapshot.conceptVersion !== step.conceptVersion)
    conflict('The tutor response does not match the saved study answer.');
  return step;
}

function requireResponseOperation(
  sql: WriteSql,
  chat: ChatTurn,
  step: StudyStep,
  operationId: string,
  reviewConsentId: string | undefined,
): void {
  const operation = readOperation(sql, chat.sessionId, operationId);
  if (!operation || operation.stepId !== step.id)
    conflict('The tutor response does not match a saved answer operation.');
  if (operation.revision !== step.revision)
    conflict('The tutor response does not match the saved answer revision.');
  if (operation.reviewConsentId !== reviewConsentId)
    conflict('Review access changed after this answer was saved.');
  const binding = parseAnswerBinding(operation.binding);
  if (
    !binding ||
    binding.stepId !== step.id ||
    binding.revision !== step.revision - 1 ||
    binding.answer !== step.answer ||
    binding.reviewModelId === undefined ||
    !sameSelection(binding.selection, step.selection)
  )
    conflict('The tutor response does not match a saved answer operation.');
  if (binding.reviewModelId !== chat.modelId)
    conflict('The tutor response model does not match the approved review model.');
  if (step.tutorRequest !== undefined && step.tutorRequest.modelId !== chat.modelId)
    conflict('The tutor response model does not match the pinned tutor model.');
}

function claimTutorResponseTx(sql: WriteSql, chat: ChatTurn, reviewConsentId?: string): void {
  const tutor = requireResponseTutor(chat);
  const session = findSession(sql, chat.sessionId);
  if (!session) throw new ChatStoreError('not_found', 'Chat session not found.');
  if (chat.create) conflict();
  checkAvailable(sql, chat, session);
  const existing = readResponseClaim(sql, chat.sessionId, tutor.operationId);
  if (existing !== undefined) {
    if (existing.turnId === chat.turnId) conflict('This tutor response was already submitted.');
    conflict('This answer was already submitted for feedback.');
  }
  if (readResponseTurnClaim(sql, chat.sessionId, chat.turnId) !== undefined)
    conflict('This tutor response turn was already used.');
  const step = requireResponseStep(sql, chat, session, tutor);
  requireResponseOperation(sql, chat, step, tutor.operationId, reviewConsentId);
  sql.run(
    `INSERT INTO chat_tutor_response_claims (session_id, operation_id, turn_id, step_id,
    revision, model_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    chat.sessionId,
    tutor.operationId,
    chat.turnId,
    step.id,
    step.revision,
    chat.modelId,
    Date.now(),
  );
}

function readRevisionSnapshot(
  sql: ReadSql,
  sessionId: string,
  stepId: string,
  revision: number,
): StudyStep | undefined {
  const row = sql.get(
    `SELECT s.id, s.session_id AS sessionId, s.concept_id AS conceptId,
      s.title, s.topic, s.prompt, s.mode, s.reason, s.read_only AS readOnly,
      r.revision, r.concept_version AS conceptVersion, r.phase, r.answer, r.revealed,
      r.reference, r.outcome, r.sync_id AS syncId, r.tutor_request AS tutorRequest,
      r.selection AS selection, r.exercise AS exercise
    FROM chat_study_revisions AS r
    JOIN chat_study_steps AS s ON s.session_id = r.session_id AND s.id = r.step_id
    WHERE r.session_id = ? AND r.step_id = ? AND r.revision = ?`,
    sessionId,
    stepId,
    revision,
  );
  if (!row) return undefined;
  return studyStepFromRow(row, sessionId) ?? malformed();
}

function insertRevision(sql: WriteSql, step: StudyStep, ms: number): void {
  sql.run(
    `INSERT INTO chat_study_revisions (session_id, step_id, revision, phase, answer, revealed,
    reference, outcome, sync_id, concept_version, tutor_request, selection, exercise, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    step.sessionId,
    step.id,
    step.revision,
    step.phase,
    step.answer ?? null,
    step.revealed ? 1 : 0,
    step.reference ?? null,
    step.outcome ?? null,
    step.syncId ?? null,
    step.conceptVersion,
    step.tutorRequest === undefined ? null : JSON.stringify(step.tutorRequest),
    step.selection === undefined ? null : JSON.stringify(step.selection),
    step.exercise === undefined ? null : JSON.stringify(step.exercise),
    ms,
  );
}

function insertOperation(
  sql: WriteSql,
  sessionId: string,
  operationId: string,
  stepId: string,
  revision: number,
  binding: string | undefined,
  ms: number,
  reviewConsentId?: string,
): void {
  sql.run(
    `INSERT INTO chat_study_operations (session_id, operation_id, step_id, revision, binding,
    created_at, review_consent_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    operationId,
    stepId,
    revision,
    binding ?? null,
    ms,
    reviewConsentId ?? null,
  );
}

function insertSkip(sql: WriteSql, step: StudyStep, ms: number): void {
  sql.run(
    `INSERT OR IGNORE INTO chat_study_skips (session_id, step_id, topic, created_at)
    VALUES (?, ?, ?, ?)`,
    step.sessionId,
    step.id,
    step.topic,
    ms,
  );
}

function insertStudyStep(
  sql: WriteSql,
  step: StudyStep,
  seq: number,
  turnId: string,
  createdAt: number,
  updatedAt: number,
): void {
  sql.run(
    `INSERT INTO chat_study_steps (session_id, id, seq, turn_id, concept_id, concept_version,
    title, topic, prompt, mode, reason, phase, revision, answer, revealed, reference, outcome,
    sync_id, read_only, tutor_request, selection, exercise, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    step.sessionId,
    step.id,
    seq,
    turnId,
    step.conceptId,
    step.conceptVersion,
    step.title,
    step.topic,
    step.prompt,
    step.mode,
    step.reason,
    step.phase,
    step.revision,
    step.answer ?? null,
    step.revealed ? 1 : 0,
    step.reference ?? null,
    step.outcome ?? null,
    step.syncId ?? null,
    step.readOnly === true ? 1 : 0,
    step.tutorRequest === undefined ? null : JSON.stringify(step.tutorRequest),
    step.selection === undefined ? null : JSON.stringify(step.selection),
    step.exercise === undefined ? null : JSON.stringify(step.exercise),
    createdAt,
    updatedAt,
  );
}

function updateStudyProjection(sql: WriteSql, step: StudyStep, ms: number): void {
  sql.run(
    `UPDATE chat_study_steps SET phase = ?, revision = ?, answer = ?, selection = ?, revealed = ?,
    reference = ?, outcome = ?, sync_id = ?, exercise = ?, updated_at = ?
    WHERE session_id = ? AND id = ?`,
    step.phase,
    step.revision,
    step.answer ?? null,
    step.selection === undefined ? null : JSON.stringify(step.selection),
    step.revealed ? 1 : 0,
    step.reference ?? null,
    step.outcome ?? null,
    step.syncId ?? null,
    step.exercise === undefined ? null : JSON.stringify(step.exercise),
    ms,
    step.sessionId,
    step.id,
  );
}

function touchSessionForStudy(
  sql: WriteSql,
  sessionId: string,
  selection: StudySelection | undefined,
  ms: number,
  nextSeq?: number,
): void {
  sql.run(
    `UPDATE chat_sessions SET
      model_id = CASE WHEN ? = 1 THEN ? ELSE model_id END,
      reasoning_level = CASE WHEN ? = 1 THEN ? ELSE reasoning_level END,
      updated_at = ?,
      last_activity_at = ?,
      next_seq = coalesce(?, next_seq)
    WHERE id = ?`,
    selection?.modelId === undefined ? 0 : 1,
    selection?.modelId ?? null,
    selection?.reasoningLevel === undefined ? 0 : 1,
    selection?.reasoningLevel ?? null,
    ms,
    ms,
    nextSeq ?? null,
    sessionId,
  );
}

function activity(sql: WriteSql): number {
  const clock = sql.get<{ ms: number }>(
    `UPDATE chat_activity_clock
    SET last_ms = max(last_ms + 1, ?) WHERE singleton = 1 RETURNING last_ms AS ms`,
    Date.now(),
  );
  if (!clock || iso(clock.ms) === undefined) malformed();
  return clock.ms;
}

function pageBounds(page: SyncPageRequest | undefined, defaultLimit: number, maxLimit: number) {
  const limit = page?.limit ?? defaultLimit;
  if (!Number.isSafeInteger(limit) || limit < 1) invalid();
  if (page && page.direction !== 'tail' && page.direction !== 'before') invalid();
  const before = page?.direction === 'before' ? page.cursor : Number.MAX_SAFE_INTEGER;
  if (before === undefined || !Number.isSafeInteger(before) || before < 0) invalid();
  return { limit: Math.min(limit, maxLimit), before };
}

/** Consume newest first. Stop before the first omitted item so the exclusive cursor reaches it. */
function collectPage<T>(
  rows: Iterable<Row>,
  decode: (row: Row) => T | undefined,
  items: T[],
  limit: number,
  baseBytes: number,
) {
  let bytes = baseBytes - 1; // Each item adds one separator except the first.
  const meta: { hasOlder: boolean; truncated?: boolean } = { hasOlder: false };
  for (const row of rows) {
    const item = decode(row);
    if (item === undefined) {
      meta.truncated = true;
      continue;
    }
    if (items.length === limit) return { ...meta, hasOlder: true };
    bytes += jsonBytes(item) + 1;
    if (bytes > PAGE_BYTES) {
      meta.hasOlder = true;
      meta.truncated = true;
      break;
    }
    items.push(item);
  }
  if (!items.length && meta.truncated) malformed();
  return meta;
}

function readTranscript(
  sql: ReadSql,
  id: string,
  page?: SyncPageRequest,
  program?: TutorProgram,
): ChatTranscriptSnapshot {
  const { summary: session, nextSeq } = requireSession(sql, id);
  if (
    program !== undefined &&
    (program.sessionId !== id || !TutorProgramSchema.safeParse(program).success)
  )
    invalid();
  const { before, limit } = pageBounds(
    page,
    CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT,
    CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  );
  const activeStep = activeStudyStepRow(sql, id);
  if ((activeStep?.id ?? undefined) !== session.activeStepId) malformed();
  const messages: ChatMessage[] = [];
  const rows = sql.iterate(
    `SELECT ${MESSAGE_COLUMNS}, 'chat' AS kind, NULL AS sessionId, NULL AS conceptId,
      NULL AS conceptVersion, NULL AS title, NULL AS topic, NULL AS prompt, NULL AS mode,
      NULL AS reason, NULL AS phase, NULL AS revision, NULL AS answer, NULL AS revealed,
      NULL AS reference, NULL AS outcome, NULL AS syncId, NULL AS readOnly,
      NULL AS tutorRequest, NULL AS selection, NULL AS exercise, ${TUTOR_EFFECT_COLUMNS}
    FROM chat_messages AS m
    LEFT JOIN chat_tutor_effects AS e
      ON e.session_id = m.session_id AND e.message_id = m.id
    WHERE m.session_id = ? AND m.seq < ?
    UNION ALL
    SELECT s.id AS id, s.turn_id AS turnId, s.seq AS seq, 'study' AS role, s.title AS text,
      NULL AS status, s.created_at AS createdAt, 0 AS truncated, 'study' AS kind,
      s.session_id AS sessionId, s.concept_id AS conceptId, s.concept_version AS conceptVersion,
      s.title AS title, s.topic AS topic, s.prompt AS prompt, s.mode AS mode, s.reason AS reason,
      s.phase AS phase, s.revision AS revision, s.answer AS answer, s.revealed AS revealed,
      s.reference AS reference, s.outcome AS outcome, s.sync_id AS syncId,
      s.read_only AS readOnly, s.tutor_request AS tutorRequest, s.selection AS selection,
      s.exercise AS exercise,
      NULL AS tutorEffect, NULL AS tutorKind, NULL AS tutorStepId
    FROM chat_study_steps AS s WHERE s.session_id = ? AND s.seq < ?
    ORDER BY seq DESC LIMIT ?`,
    id,
    before,
    id,
    before,
    limit + 1,
  );
  let expected = Math.min(before, nextSeq) - 1;
  const baseBytes = jsonBytes({
    session,
    ...(activeStep ? { activeStep } : {}),
    ...(program === undefined ? {} : { program }),
    messages,
    hasOlder: false,
    truncated: false,
  });
  const meta = collectPage(
    rows,
    (row) => {
      if (row.seq !== expected--) malformed();
      if (row.role === 'study') {
        if (row.kind !== 'study') malformed();
        const createdAt = iso(row.createdAt);
        if (createdAt === undefined) malformed();
        const step = studyStepFromRow(row, id) ?? malformed();
        return (
          studyMessage(step, {
            id: row.id as string,
            turnId: row.turnId as string,
            seq: row.seq as number,
            createdAt,
          }) ?? malformed()
        );
      }
      if (row.kind !== 'chat') malformed();
      return messageRow(row);
    },
    messages,
    limit,
    baseBytes,
  );
  if (!meta.hasOlder && expected > 0) malformed();
  return {
    session,
    messages: messages.reverse(),
    ...(activeStep ? { activeStep } : {}),
    ...(program === undefined ? {} : { program }),
    ...meta,
  };
}

function historySequence(value: unknown, previous: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value >= previous)
    malformed();
  return value;
}

function concealedHistoryFilter(sql: ReadSql, id: string): string {
  const active = activeStudyStepRow(sql, id);
  if (active === undefined || active.revealed) return '';
  if (active.mode !== 'recall' && active.mode !== 'diagnostic') return '';
  return `AND NOT EXISTS (
    SELECT 1 FROM chat_tutor_effects AS x
    WHERE x.session_id = m.session_id AND x.turn_id = m.turn_id
  )`;
}

function assertHistoryRowsPresent(sql: ReadSql, id: string, session: Session): void {
  if (session.nextSeq <= 1) return;
  const chat = sql.get('SELECT 1 AS present FROM chat_messages WHERE session_id = ? LIMIT 1', id);
  if (chat) return;
  const study = sql.get(
    'SELECT 1 AS present FROM chat_study_steps WHERE session_id = ? LIMIT 1',
    id,
  );
  if (!study) malformed();
}

function historyRow(row: Row, previous: number): { seq: number; message: ChatTextMessage } {
  return { seq: historySequence(row.seq, previous), message: messageRow(row) };
}

function readHistory(sql: ReadSql, id: string): TaskMessage[] {
  const session = findSession(sql, id);
  if (!session) return [];
  const messages: TaskMessage[] = [];
  const limit = LLM_MESSAGES_MAX_COUNT - 1;
  const rows = sql.iterate(
    `SELECT ${MESSAGE_COLUMNS}, ${TUTOR_EFFECT_COLUMNS}
    FROM chat_messages AS m
    LEFT JOIN chat_tutor_effects AS e
      ON e.session_id = m.session_id AND e.message_id = m.id
    WHERE m.session_id = ? AND (m.role = 'learner' OR m.status IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM chat_turns AS t
      WHERE t.session_id = m.session_id AND t.turn_id = m.turn_id AND t.response = 1
    )
    ${concealedHistoryFilter(sql, id)}
    ORDER BY m.seq DESC LIMIT ?`,
    id,
    limit,
  );
  let previous = session.nextSeq;
  let sawRow = false;
  for (const row of rows) {
    const decoded = historyRow(row, previous);
    previous = decoded.seq;
    sawRow = true;
    const content = prefix(decoded.message.text, LLM_MESSAGE_MAX_LENGTH);
    if (decoded.message.status === 'stopped' || !content.trim()) continue;
    messages.push({
      role: decoded.message.role === 'learner' ? 'user' : 'assistant',
      content,
    });
    if (messages.length === limit) break;
  }
  if (!sawRow) assertHistoryRowsPresent(sql, id, session);
  return messages.reverse();
}

function checkAvailable(sql: ReadSql, chat: ChatTurn, session: Session | undefined): void {
  if (chat.create && session) conflict();
  if (!session && !chat.create) throw new ChatStoreError('not_found', 'Chat session not found.');
  if (!session) return;
  if (
    sql.get(
      `SELECT 1 FROM chat_study_steps
      WHERE session_id = ? AND read_only = 0 AND phase NOT IN ('completed', 'skipped')
        AND exercise IS NOT NULL LIMIT 1`,
      chat.sessionId,
    )
  )
    conflict('This chat session has an active exercise.');
  if (
    sql.get(
      'SELECT 1 FROM chat_turns WHERE session_id = ? AND turn_id = ?',
      chat.sessionId,
      chat.turnId,
    ) ||
    sql.get(
      'SELECT 1 FROM chat_messages WHERE session_id = ? AND turn_id = ?',
      chat.sessionId,
      chat.turnId,
    ) ||
    sql.get(
      'SELECT 1 FROM chat_messages WHERE session_id = ? AND id IN (?, ?)',
      chat.sessionId,
      chat.learnerMessageId,
      chat.assistantMessageId,
    ) ||
    sql.get(
      `SELECT 1 FROM chat_study_steps
      WHERE session_id = ? AND (id IN (?, ?) OR turn_id IN (?, ?))`,
      chat.sessionId,
      chat.learnerMessageId,
      chat.assistantMessageId,
      chat.turnId,
      chat.learnerMessageId,
    )
  )
    conflict();
}

function readTurn(sql: ReadSql, chat: ChatTurn): ChatTextMessage[] | undefined {
  const turn = sql.get(
    `SELECT learner_message_id, assistant_message_id, status, model_id, response
    FROM chat_turns WHERE session_id = ? AND turn_id = ?`,
    chat.sessionId,
    chat.turnId,
  );
  if (!turn) return undefined;
  if (turn.response !== 0 && turn.response !== 1) malformed();
  if (
    turn.learner_message_id !== chat.learnerMessageId ||
    turn.assistant_message_id !== chat.assistantMessageId ||
    turn.model_id !== chat.modelId ||
    turn.response !== (chat.tutor?.intent === 'response' ? 1 : 0)
  )
    conflict();
  const rows = sql.all(
    `SELECT ${MESSAGE_COLUMNS}, ${TUTOR_EFFECT_COLUMNS}
    FROM chat_messages AS m
    LEFT JOIN chat_tutor_effects AS e
      ON e.session_id = m.session_id AND e.message_id = m.id
    WHERE m.session_id = ? AND m.turn_id = ? ORDER BY m.seq`,
    chat.sessionId,
    chat.turnId,
  );
  const messages = rows.map(messageRow);
  const [learner, assistant] = messages;
  if (
    learner?.role !== 'learner' ||
    learner.id !== chat.learnerMessageId ||
    assistant?.role !== 'assistant' ||
    assistant.id !== chat.assistantMessageId ||
    assistant.seq !== learner.seq + 1 ||
    turn.status !== (assistant.status ?? 'completed')
  )
    malformed();
  return messages;
}

function readTutorHistory(sql: ReadSql, sessionId: string, stepId: string): TutorEffect[] {
  const rows = sql.all(
    `SELECT e.effect AS tutorEffect, e.kind AS tutorKind, e.step_id AS tutorStepId
    FROM chat_tutor_effects AS e
    WHERE e.session_id = ? AND e.step_id = ?
    ORDER BY e.seq DESC LIMIT ?`,
    sessionId,
    stepId,
    TUTOR_HISTORY_LIMIT,
  );
  const effects: TutorEffect[] = [];
  for (const row of rows) {
    const effect = tutorEffectFromTableRow(row);
    if (effect.kind === 'program') malformed();
    effects.push(effect);
  }
  return effects.reverse();
}

function readTutorOffer(
  sql: ReadSql,
  sessionId: string,
  messageId: string,
): TutorOffer | undefined {
  const row = sql.get(
    `SELECT m.role AS role, m.status AS status, m.turn_id AS turnId,
      t.model_id AS modelId, t.reasoning_level AS reasoningLevel,
      s.reasoning_level AS sessionReasoning, ${TUTOR_EFFECT_COLUMNS}
    FROM chat_messages AS m
    LEFT JOIN chat_turns AS t
      ON t.session_id = m.session_id AND t.turn_id = m.turn_id
    LEFT JOIN chat_sessions AS s ON s.id = m.session_id
    LEFT JOIN chat_tutor_effects AS e
      ON e.session_id = m.session_id AND e.message_id = m.id
    WHERE m.session_id = ? AND m.id = ?`,
    sessionId,
    messageId,
  );
  if (!row) return undefined;
  if (row.role !== 'assistant') return undefined;
  if (row.status === 'stopped') return undefined;
  if (row.status !== null && row.status !== undefined) malformed();
  if (row.tutorEffect === null || row.tutorEffect === undefined) return undefined;
  const effect = rowTutorEffect(row);
  if (effect === undefined || effect.kind !== 'program') return undefined;
  if (
    typeof row.turnId !== 'string' ||
    row.turnId.length === 0 ||
    typeof row.modelId !== 'string' ||
    row.modelId.length === 0
  )
    malformed();
  const reasoning = routeReasoning(row.reasoningLevel, row.sessionReasoning);
  return {
    goal: effect.goal,
    modelId: row.modelId,
    ...(reasoning === undefined ? {} : { reasoningLevel: reasoning }),
    turnId: row.turnId,
  };
}

function routeReasoning(turnValue: unknown, sessionValue: unknown): string | undefined {
  if (typeof turnValue === 'string' && turnValue.length > 0) return turnValue;
  if (typeof sessionValue === 'string' && sessionValue.length > 0) return sessionValue;
  return undefined;
}

function insertSession(
  sql: WriteSql,
  args: SessionSeed,
  name: string,
  usage: number | undefined,
  ms: number,
  nextSeq: number,
): void {
  sql.run(
    `INSERT INTO chat_sessions (id, title, goal, model_id, reasoning_level, context_used_tokens,
    created_at, updated_at, last_activity_at, next_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args.sessionId,
    name,
    args.goal ?? null,
    args.modelId ?? null,
    args.reasoningLevel ?? null,
    usage ?? null,
    ms,
    ms,
    ms,
    nextSeq,
  );
}

interface PreparedTutorCommit {
  effect: TutorEffect;
  newStep?: StudyStep;
  operationId?: string;
  binding?: string;
}

function prepareTutorCommit(
  sql: WriteSql,
  chat: ChatTurn,
  tutor: TutorCommit,
): PreparedTutorCommit {
  const effect = validatedTutorEffect(tutor.effect);
  if (effect.kind === 'program') {
    if (tutor.step !== undefined) invalid('Program offers cannot include a study step.');
    return { effect };
  }
  if (effect.kind === 'assessment' && tutor.step !== undefined)
    invalid('Assessment effects cannot create a study step.');
  if (tutor.step === undefined) {
    const card = readStudyCard(sql, chat.sessionId, effect.stepId);
    if (
      !card ||
      card.step.readOnly === true ||
      !isActiveStudyPhase(card.step.phase) ||
      card.step.revision !== effect.revision
    )
      conflict('The tutor effect does not match the active study step.');
    return { effect };
  }
  const step = normalizeStudyStep(tutor.step);
  if (
    !step ||
    step.sessionId !== chat.sessionId ||
    step.readOnly === true ||
    !isActiveStudyPhase(step.phase) ||
    step.revision !== 1
  )
    invalid('Invalid tutor study step.');
  if (step.id !== effect.stepId || step.revision !== effect.revision)
    conflict('The tutor effect does not match the new study step.');
  if (step.tutorRequest?.document !== undefined) {
    if (
      effect.kind !== 'present' ||
      chat.tutor?.intent !== 'conversation' ||
      chat.tutor.stepId !== undefined ||
      step.phase !== 'awaiting_answer' ||
      step.selection !== undefined ||
      step.tutorRequest.messageId !== chat.assistantMessageId ||
      step.tutorRequest.modelId !== chat.modelId
    )
      invalid('A learning document must belong to its committed tutor question.');
  }
  if (sql.get('SELECT 1 FROM chat_study_steps WHERE id = ?', step.id))
    conflict('This study step identifier is already in use.');
  return {
    effect,
    newStep: step,
    operationId: tutorStepOperationId(chat.turnId),
    binding: `tutor:${chat.turnId}`,
  };
}

function insertTutorEffect(
  sql: WriteSql,
  chat: ChatTurn,
  assistantSeq: number,
  effect: TutorEffect,
  ms: number,
): void {
  const stepId = effect.kind === 'program' ? null : effect.stepId;
  sql.run(
    `INSERT INTO chat_tutor_effects (session_id, message_id, turn_id, seq, kind, step_id,
    effect, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    chat.sessionId,
    chat.assistantMessageId,
    chat.turnId,
    assistantSeq,
    effect.kind,
    stepId,
    JSON.stringify(effect),
    ms,
  );
}

function turnMessages(
  chat: ChatTurn,
  seq: number,
  createdAt: string,
  input: CommitInput,
  prepared: PreparedTutorCommit | undefined,
): ChatTextMessage[] {
  const learner: ChatTextMessage = {
    id: chat.learnerMessageId,
    turnId: chat.turnId,
    seq,
    role: 'learner',
    ...boundedText(input.learnerText),
    createdAt,
  };
  const assistantBase = {
    id: chat.assistantMessageId,
    turnId: chat.turnId,
    seq: seq + 1,
    role: 'assistant' as const,
    ...boundedText(input.assistantText),
    ...(input.stopped ? { status: 'stopped' as const } : {}),
    createdAt,
  };
  const assistant: ChatTextMessage =
    prepared === undefined ? assistantBase : { ...assistantBase, tutor: prepared.effect };
  return [learner, assistant];
}

function writeTurnSession(
  sql: WriteSql,
  current: Session | undefined,
  chat: ChatTurn,
  input: CommitInput,
  ms: number,
  seq: number,
  firstText: string,
): void {
  if (!current) {
    insertSession(
      sql,
      { ...chat, reasoningLevel: input.reasoningLevel },
      title(firstText),
      input.contextUsedTokens,
      ms,
      seq + 2,
    );
    return;
  }
  sql.run(
    `UPDATE chat_sessions SET model_id = ?, reasoning_level = ?, context_used_tokens = coalesce(?, context_used_tokens),
    updated_at = ?, last_activity_at = ?, next_seq = ? WHERE id = ?`,
    chat.modelId,
    input.reasoningLevel ?? null,
    input.contextUsedTokens ?? null,
    ms,
    ms,
    seq + 2,
    chat.sessionId,
  );
}

function writeTurnRecords(
  sql: WriteSql,
  chat: ChatTurn,
  input: CommitInput,
  messages: ChatTextMessage[],
  ms: number,
): void {
  sql.run(
    `INSERT INTO chat_turns (session_id, turn_id, status, learner_message_id, assistant_message_id,
    model_id, reasoning_level, context_used_tokens, committed_at, response)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    chat.sessionId,
    chat.turnId,
    input.stopped ? 'stopped' : 'completed',
    chat.learnerMessageId,
    chat.assistantMessageId,
    chat.modelId,
    input.reasoningLevel ?? null,
    input.contextUsedTokens ?? null,
    ms,
    chat.tutor?.intent === 'response' ? 1 : 0,
  );
  for (const message of messages) {
    sql.run(
      `INSERT INTO chat_messages (session_id, seq, id, turn_id, role, text, status, created_at, truncated)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      chat.sessionId,
      message.seq,
      message.id,
      chat.turnId,
      message.role,
      message.text,
      message.status ?? null,
      ms,
      message.truncated ? 1 : 0,
    );
  }
}

function persistPreparedTutor(
  sql: WriteSql,
  chat: ChatTurn,
  prepared: PreparedTutorCommit | undefined,
  assistantSeq: number,
  ms: number,
): StudySaveResult | undefined {
  if (prepared === undefined) return undefined;
  let study: StudySaveResult | undefined;
  if (prepared.newStep && prepared.operationId) {
    study = saveStudyStepTx(
      sql,
      prepared.newStep,
      prepared.operationId,
      undefined,
      prepared.binding,
      undefined,
      true,
    );
  }
  insertTutorEffect(sql, chat, assistantSeq, prepared.effect, ms);
  return study;
}

function appendTurn(sql: WriteSql, input: CommitInput): CommitResult {
  const { chat, learnerText, tutor } = input;
  const current = findSession(sql, chat.sessionId);
  const prior = current && readTurn(sql, chat);
  if (current && prior) {
    if (prior[0]?.text !== boundedText(learnerText).text) conflict();
    return { session: current.summary, messages: prior, inserted: false };
  }
  if (input.stopped && tutor !== undefined) invalid('Stopped turns cannot carry tutor effects.');
  checkAvailable(sql, chat, current);
  const prepared = tutor === undefined ? undefined : prepareTutorCommit(sql, chat, tutor);
  const seq = current?.nextSeq ?? 1;
  const ms = activity(sql);
  const messages = turnMessages(chat, seq, new Date(ms).toISOString(), input, prepared);
  writeTurnSession(sql, current, chat, input, ms, seq, messages[0]!.text);
  writeTurnRecords(sql, chat, input, messages, ms);
  const study = persistPreparedTutor(sql, chat, prepared, seq + 1, ms);
  return {
    session: requireSession(sql, chat.sessionId).summary,
    messages,
    inserted: true,
    ...(study === undefined ? {} : { study }),
  };
}

function forkAnchorSeq(sql: ReadSql, sessionId: string, messageId: string): number {
  const anchor = sql.get(
    `SELECT ${MESSAGE_COLUMNS}, ${TUTOR_EFFECT_COLUMNS}
    FROM chat_messages AS m
    LEFT JOIN chat_tutor_effects AS e
      ON e.session_id = m.session_id AND e.message_id = m.id
    WHERE m.session_id = ? AND m.id = ?`,
    sessionId,
    messageId,
  );
  if (anchor) return messageRow(anchor).seq;
  const card = readStudyCard(sql, sessionId, messageId);
  if (!card) throw new ChatStoreError('not_found', 'Chat message not found.');
  return card.seq;
}

function freezeExerciseStep(step: StudyStep, frozen: StudyStep): void {
  const exercise = step.exercise;
  if (exercise === undefined) return;
  // Exercise state may contain hidden question material, answers and programmatic response
  // fields. Keep only a bounded inert prompt and drop the rest. Sourced prompts cannot be
  // rechecked for withdrawal in a branch, so they are omitted entirely.
  const sourced = exercise.items.some((item) => item.origin === 'sourced');
  if (!sourced) {
    const item = exercise.items[exercise.index] ?? exercise.items[0];
    if (item !== undefined) {
      const readable = prefix(learningDocumentText(item.document), STUDY_STEP_PROMPT_MAX_LENGTH);
      if (readable.trim().length > 0) frozen.prompt = readable;
    }
  }
  delete frozen.exercise;
  delete frozen.answer;
  delete frozen.reference;
  if (frozen.phase === 'completed') {
    // A frozen copy keeps no answer, so it cannot remain a completed recall step.
    frozen.phase = 'skipped';
    delete frozen.outcome;
    delete frozen.syncId;
  }
}

function copyStudyRow(sql: WriteSql, row: Row, sessionId: string, targetSessionId: string): number {
  const step = studyStepFromRow(row, sessionId) ?? malformed();
  if (
    typeof row.seq !== 'number' ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 1 ||
    typeof row.createdAt !== 'number'
  )
    malformed();
  const branchId = randomUUID();
  const document = step.tutorRequest?.document;
  const frozen: StudyStep = { ...step, id: branchId, sessionId: targetSessionId, readOnly: true };
  // A fork has no live identifiers and no extracted answer state tied to them.
  delete frozen.selection;
  freezeExerciseStep(step, frozen);
  if (document !== undefined && step.tutorRequest !== undefined) {
    const readable = prefix(learningDocumentText(document), STUDY_STEP_PROMPT_MAX_LENGTH);
    if (readable.trim().length > 0) frozen.prompt = readable;
    const request = { ...step.tutorRequest };
    delete request.document;
    frozen.tutorRequest = request;
  }
  insertStudyStep(sql, frozen, row.seq, branchId, row.createdAt, row.createdAt);
  insertRevision(sql, frozen, typeof row.updatedAt === 'number' ? row.updatedAt : row.createdAt);
  return row.seq;
}

function copyStudyPrefix(
  sql: WriteSql,
  sessionId: string,
  targetSessionId: string,
  last: number,
): number {
  let copied = 0;
  let afterSeq = 0;
  for (;;) {
    const rows = sql.all(
      `SELECT ${STUDY_COLUMNS}, seq, created_at AS createdAt, updated_at AS updatedAt
      FROM chat_study_steps
      WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 64`,
      sessionId,
      afterSeq,
      last,
    );
    for (const row of rows) {
      const seq = copyStudyRow(sql, row, sessionId, targetSessionId);
      if (seq <= afterSeq) malformed();
      afterSeq = seq;
      copied += 1;
    }
    if (rows.length < 64) return copied;
  }
}

function forkEffectText(effect: TutorEffect): string {
  switch (effect.kind) {
    case 'program':
      return effect.goal;
    case 'present':
      return effect.text;
    case 'assessment':
      return effect.rationale;
  }
}

function preserveForkText(
  sql: WriteSql,
  sessionId: string,
  targetSessionId: string,
  last: number,
): void {
  const rows = sql.all(
    `SELECT m.id AS id, e.effect AS tutorEffect, e.kind AS tutorKind,
      e.step_id AS tutorStepId
    FROM chat_messages AS m
    JOIN chat_tutor_effects AS e
      ON e.session_id = m.session_id AND e.message_id = m.id
    WHERE m.session_id = ? AND m.seq BETWEEN 1 AND ? AND m.role = 'assistant'
      AND trim(m.text) = ''`,
    sessionId,
    last,
  );
  for (const row of rows) {
    if (typeof row.id !== 'string') malformed();
    const effect = tutorEffectFromTableRow(row);
    const text = forkEffectText(effect);
    if (!text.trim()) continue;
    sql.run(
      `UPDATE chat_messages SET text = ? WHERE session_id = ? AND id = ? AND role = 'assistant'`,
      boundedText(text).text,
      targetSessionId,
      row.id,
    );
  }
}

function copyPrefix(sql: WriteSql, { sessionId, messageId }: ChatSessionFork): ChatSessionSummary {
  const { summary, nextSeq } = requireSession(sql, sessionId);
  const last = forkAnchorSeq(sql, sessionId, messageId);
  if (last >= nextSeq) malformed();
  const id = randomUUID();
  insertSession(
    sql,
    {
      sessionId: id,
      ...(summary.modelId === undefined ? {} : { modelId: summary.modelId }),
      ...(summary.reasoningLevel === undefined ? {} : { reasoningLevel: summary.reasoningLevel }),
      ...(summary.goal === undefined ? {} : { goal: summary.goal }),
    },
    title(`Branch of ${summary.title}`),
    summary.contextUsedTokens,
    activity(sql),
    last + 1,
  );
  const copiedChat = sql.run(
    `INSERT INTO chat_messages (session_id, seq, id, turn_id, role, text, status, created_at, truncated)
    SELECT ?, seq, id, turn_id, role, text, status, created_at, truncated FROM chat_messages
    WHERE session_id = ? AND seq BETWEEN 1 AND ?`,
    id,
    sessionId,
    last,
  );
  // A learner anchor copies the question, not a receipt for the unselected answer.
  sql.run(
    `INSERT INTO chat_turns (session_id, turn_id, status, learner_message_id, assistant_message_id,
    model_id, reasoning_level, context_used_tokens, committed_at, response)
    SELECT ?, t.turn_id, t.status, t.learner_message_id, t.assistant_message_id, t.model_id,
      t.reasoning_level, t.context_used_tokens, t.committed_at, t.response
    FROM chat_messages AS m
    JOIN chat_turns AS t ON t.session_id = m.session_id AND t.turn_id = m.turn_id
    WHERE m.session_id = ? AND m.seq <= ? AND m.role = 'assistant'`,
    id,
    sessionId,
    last,
  );
  preserveForkText(sql, sessionId, id, last);
  const copiedStudy = copyStudyPrefix(sql, sessionId, id, last);
  if (copiedChat.changes + copiedStudy !== last) malformed();
  return requireSession(sql, id).summary;
}

function studyResult(sql: WriteSql, sessionId: string, stepId: string): StudySaveResult {
  const card = readStudyCard(sql, sessionId, stepId);
  if (!card) malformed();
  return {
    session: requireSession(sql, sessionId).summary,
    message: studyCardMessage(card),
  };
}

function replayStudyOperation(
  sql: WriteSql,
  step: StudyStep,
  existingOperation: StudyOperationRow,
  binding: string | undefined,
): StudySaveResult {
  if (existingOperation.stepId !== step.id)
    conflict('This study operation is bound to another step.');
  if (existingOperation.binding !== undefined || binding !== undefined) {
    if (existingOperation.binding !== binding)
      conflict('This study operation was already used for different content.');
  } else {
    const recorded = readRevisionSnapshot(sql, step.sessionId, step.id, existingOperation.revision);
    if (!recorded) malformed();
    if (!sameStudySnapshot(recorded, step))
      conflict('This study operation was already used for different content.');
  }
  return studyResult(sql, step.sessionId, step.id);
}

function updateExistingStudyStep(
  sql: WriteSql,
  card: StudyCard,
  step: StudyStep,
  operationId: string,
  selection: StudySelection | undefined,
  binding: string | undefined,
  reviewConsentId?: string,
): StudySaveResult {
  const current = card.step;
  if (current.readOnly === true) conflict('A frozen study step cannot be changed.');
  if (!sameImmutableStudyFields(current, step))
    conflict('A study step cannot change its pinned prompt or concept.');
  if (current.selection !== undefined) {
    if (
      step.answer !== current.answer ||
      !sameSelection(step.selection, current.selection) ||
      parseAnswerBinding(binding) !== undefined
    )
      conflict('A submitted study selection cannot be changed.');
  } else if (step.selection !== undefined && current.answer !== undefined) {
    conflict('A submitted study selection cannot be changed.');
  }
  if (step.revision === current.revision && sameStudySnapshot(current, step)) {
    if (binding === undefined) conflict('This study operation conflicts with the saved step.');
    insertOperation(
      sql,
      step.sessionId,
      operationId,
      step.id,
      current.revision,
      binding,
      Date.now(),
    );
    return {
      session: requireSession(sql, step.sessionId).summary,
      message: studyCardMessage(card),
    };
  }
  if (current.phase === 'completed' || current.phase === 'skipped')
    conflict('A finished study step cannot be changed.');
  if (step.revision !== current.revision + 1) conflict('The study step revision is out of date.');
  const ms = activity(sql);
  updateStudyProjection(sql, step, ms);
  insertRevision(sql, step, ms);
  insertOperation(
    sql,
    step.sessionId,
    operationId,
    step.id,
    step.revision,
    binding,
    ms,
    reviewConsentId,
  );
  if (step.phase === 'skipped' && step.exercise === undefined) insertSkip(sql, step, ms);
  touchSessionForStudy(sql, step.sessionId, selection, ms);
  return studyResult(sql, step.sessionId, step.id);
}

function assertNewStudyStepAvailable(
  sql: WriteSql,
  step: StudyStep,
  existingSession: Session | undefined,
): void {
  if (sql.get('SELECT 1 FROM chat_study_steps WHERE id = ?', step.id))
    conflict('This study step identifier is already in use.');
  if (!existingSession) return;
  if (
    sql.get(
      `SELECT 1 FROM chat_messages WHERE session_id = ? AND (id = ? OR turn_id = ?)`,
      step.sessionId,
      step.id,
      step.id,
    ) ||
    sql.get(
      'SELECT 1 FROM chat_turns WHERE session_id = ? AND turn_id = ?',
      step.sessionId,
      step.id,
    )
  )
    conflict();
  if (
    sql.get(
      `SELECT 1 FROM chat_study_steps
      WHERE session_id = ? AND read_only = 0 AND phase NOT IN ('completed', 'skipped')`,
      step.sessionId,
    )
  )
    conflict('An active study step already exists in this session.');
}

function createStudyStep(
  sql: WriteSql,
  existingSession: Session | undefined,
  step: StudyStep,
  operationId: string,
  selection: StudySelection | undefined,
  binding: string | undefined,
  allowDocument: boolean,
): StudySaveResult {
  if (step.readOnly === true) invalid('Read-only study steps come from history snapshots.');
  if (step.revision !== 1) invalid('New study steps must start at revision 1.');
  if (!allowDocument && step.tutorRequest?.document !== undefined)
    invalid('A learning document can only be committed with its tutor question.');
  assertNewStudyStepAvailable(sql, step, existingSession);
  const ms = activity(sql);
  let seq = 1;
  if (existingSession) {
    seq = existingSession.nextSeq;
    touchSessionForStudy(sql, step.sessionId, selection, ms, seq + 1);
  } else {
    insertSession(
      sql,
      {
        sessionId: step.sessionId,
        ...(selection?.modelId === undefined ? {} : { modelId: selection.modelId }),
        ...(selection?.reasoningLevel === undefined
          ? {}
          : { reasoningLevel: selection.reasoningLevel }),
      },
      title(step.title),
      undefined,
      ms,
      2,
    );
  }
  insertStudyStep(sql, step, seq, step.id, ms, ms);
  insertRevision(sql, step, ms);
  insertOperation(sql, step.sessionId, operationId, step.id, step.revision, binding, ms);
  if (step.phase === 'skipped' && step.exercise === undefined) insertSkip(sql, step, ms);
  return studyResult(sql, step.sessionId, step.id);
}

function saveStudyStepTx(
  sql: WriteSql,
  step: StudyStep,
  operationId: string,
  selection: StudySelection | undefined,
  binding: string | undefined,
  reviewConsentId?: string,
  allowDocument = false,
): StudySaveResult {
  const existingSession = findSession(sql, step.sessionId);
  const existingOperation = readOperation(sql, step.sessionId, operationId);
  if (existingOperation) return replayStudyOperation(sql, step, existingOperation, binding);
  const card = readStudyCard(sql, step.sessionId, step.id);
  if (card)
    return updateExistingStudyStep(
      sql,
      card,
      step,
      operationId,
      selection,
      binding,
      reviewConsentId,
    );
  return createStudyStep(
    sql,
    existingSession,
    step,
    operationId,
    selection,
    binding,
    allowDocument,
  );
}

function repairCompletedStudyStep(
  sql: WriteSql,
  card: StudyCard,
  step: StudyStep,
): StudySaveResult {
  const current = card.step;
  if (current.outcome !== step.outcome) conflict('The recorded study outcome is different.');
  if (!sameExerciseActivity(current.exercise, step.exercise))
    conflict('The recorded study exercise is different.');
  if (current.syncId === step.syncId || (current.syncId !== undefined && step.syncId === undefined))
    return {
      session: requireSession(sql, step.sessionId).summary,
      message: studyCardMessage(card),
    };
  if (current.syncId !== undefined) conflict('The recorded study receipt is different.');
  const updated: StudyStep = { ...current, syncId: step.syncId };
  const revisionChanged = sql.run(
    `UPDATE chat_study_revisions SET sync_id = ?
    WHERE session_id = ? AND step_id = ? AND revision = ? AND sync_id IS NULL`,
    updated.syncId ?? null,
    step.sessionId,
    step.id,
    current.revision,
  );
  if (revisionChanged.changes !== 1) malformed();
  sql.run(
    `UPDATE chat_study_steps SET sync_id = ?
    WHERE session_id = ? AND id = ?`,
    updated.syncId ?? null,
    step.sessionId,
    step.id,
  );
  return studyResult(sql, step.sessionId, step.id);
}

function completeReconciledStep(
  sql: WriteSql,
  current: StudyStep,
  step: StudyStep,
): StudySaveResult {
  if (current.phase === 'skipped') conflict('A skipped study step cannot be completed.');
  if (step.revision !== current.revision + 1) conflict('The study step revision is out of date.');
  const ms = activity(sql);
  updateStudyProjection(sql, step, ms);
  insertRevision(sql, step, ms);
  touchSessionForStudy(sql, step.sessionId, undefined, ms);
  return studyResult(sql, step.sessionId, step.id);
}

function reconcileStudyStepTx(sql: WriteSql, step: StudyStep): StudySaveResult {
  const card = readStudyCard(sql, step.sessionId, step.id);
  if (!card) throw new ChatStoreError('not_found', 'Study step not found.');
  requireSession(sql, step.sessionId);
  const current = card.step;
  if (current.readOnly === true || step.readOnly === true)
    conflict('A frozen study step cannot be reconciled.');
  if (step.phase !== 'completed') invalid('Only completed study steps can be reconciled.');
  if (!sameImmutableStudyFields(current, step))
    conflict('A study step cannot change its pinned prompt or concept.');
  if (
    step.answer !== current.answer ||
    !sameSelection(step.selection, current.selection) ||
    step.revealed !== current.revealed ||
    step.reference !== current.reference
  )
    conflict('Study step answer and assistance cannot be changed by reconciliation.');
  if (current.phase === 'completed') return repairCompletedStudyStep(sql, card, step);
  return completeReconciledStep(sql, current, step);
}

function projectExerciseSnapshot(
  snapshot: ChatTranscriptSnapshot,
  withdrawn: ((pin: ExercisePin) => boolean) | undefined,
  withheld: ((pin: ExercisePin) => boolean) | undefined,
): ChatTranscriptSnapshot {
  if (withdrawn === undefined && withheld === undefined) return snapshot;
  const withdrawnDecisions = new Map<string, boolean>();
  const withheldDecisions = new Map<string, boolean>();
  const check =
    (decisions: Map<string, boolean>, callback: (pin: ExercisePin) => boolean) =>
    (pin: ExercisePin): boolean => {
      const key = `${pin.questionId}\0${pin.questionRevision}`;
      const cached = decisions.get(key);
      if (cached !== undefined) return cached;
      const result = callback(pin);
      decisions.set(key, result);
      return result;
    };
  const checkWithdrawn = withdrawn === undefined ? undefined : check(withdrawnDecisions, withdrawn);
  const checkWithheld = withheld === undefined ? undefined : check(withheldDecisions, withheld);
  const projectStep = (step: StudyStep): StudyStep => {
    let projected = step;
    if (checkWithdrawn !== undefined) projected = redactWithdrawnStep(projected, checkWithdrawn);
    if (checkWithheld !== undefined) projected = maskTestHistoryStep(projected, checkWithheld);
    return projected;
  };
  let changed = false;
  const messages = snapshot.messages.map((message) => {
    if (message.role !== 'study') return message;
    const step = projectStep(message.step);
    if (step === message.step) return message;
    changed = true;
    return { ...message, step, text: step.title };
  });
  const activeStep =
    snapshot.activeStep === undefined ? undefined : projectStep(snapshot.activeStep);
  if (activeStep !== undefined && activeStep !== snapshot.activeStep) changed = true;
  if (!changed) return snapshot;
  return {
    ...snapshot,
    messages,
    ...(activeStep === undefined ? {} : { activeStep }),
  };
}

export class ChatSessionStore {
  constructor(
    private readonly db: DaemonDatabase,
    private readonly consentId?: (modelId: string) => string | undefined,
    private readonly withdrawn?: (pin: ExercisePin) => boolean,
    private readonly withheld?: (pin: ExercisePin) => boolean,
  ) {}

  get(id: string): ChatSessionSummary | undefined {
    validateId(id);
    return storage(() => this.db.read((sql) => findSession(sql, id)?.summary));
  }

  list(page?: SyncPageRequest): ChatSessionsSnapshot {
    const { before, limit } = pageBounds(
      page,
      CHAT_SESSIONS_PAGE_LIMIT_DEFAULT,
      CHAT_SESSIONS_PAGE_LIMIT_MAX,
    );
    return storage(() =>
      this.db.read((sql) => {
        const sessions: ChatSessionSummary[] = [];
        const rows = sql.iterate(
          `SELECT ${SESSION_COLUMNS} FROM chat_sessions
        WHERE last_activity_at < ? ORDER BY last_activity_at DESC`,
          before,
        );
        const meta = collectPage(
          rows,
          (row) => sessionRow(row)?.summary,
          sessions,
          limit,
          jsonBytes({ sessions, hasOlder: false, truncated: false }),
        );
        return { sessions, ...meta };
      }),
    );
  }

  transcript(id: string, page?: SyncPageRequest, program?: TutorProgram): ChatTranscriptSnapshot {
    validateId(id);
    const snapshot = storage(() => this.db.read((sql) => readTranscript(sql, id, page, program)));
    // Withdrawal and withheld-test checks run outside the database transaction.
    return projectExerciseSnapshot(snapshot, this.withdrawn, this.withheld);
  }

  history(id: string): TaskMessage[] {
    validateId(id);
    return storage(() => this.db.read((sql) => readHistory(sql, id)));
  }

  tutorHistory(sessionId: string, stepId: string): TutorEffect[] {
    validateId(sessionId);
    validateId(stepId);
    return storage(() => this.db.read((sql) => readTutorHistory(sql, sessionId, stepId)));
  }

  tutorOffer(sessionId: string, messageId: string): TutorOffer | undefined {
    validateId(sessionId);
    validateId(messageId);
    return storage(() => this.db.read((sql) => readTutorOffer(sql, sessionId, messageId)));
  }

  /** Bounded recent learner text for goal clarification, excluding uncommitted and study data. */
  recentLearnerMessages(sessionId: string, limit = 3): TaskMessage[] {
    validateId(sessionId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) invalid();
    return storage(() =>
      this.db.read((sql) => {
        const session = findSession(sql, sessionId);
        if (!session) return [];
        const rows = sql.all(
          `SELECT m.seq, m.text FROM chat_messages AS m
          WHERE m.session_id = ? AND m.role = 'learner'
            AND NOT EXISTS (
              SELECT 1 FROM chat_turns AS t
              WHERE t.session_id = m.session_id AND t.turn_id = m.turn_id AND t.response = 1
            )
          ORDER BY m.seq DESC LIMIT ?`,
          sessionId,
          limit,
        );
        const messages: TaskMessage[] = [];
        let previous = session.nextSeq;
        for (const row of rows) {
          previous = historySequence(row.seq, previous);
          if (typeof row.text !== 'string') malformed();
          const content = prefix(row.text, 512);
          if (content.trim()) messages.push({ role: 'user', content });
        }
        return messages.reverse();
      }),
    );
  }

  /** Latest confirmed partial/incorrect feedback for completed steps of one concept. */
  tutorConceptFeedback(sessionId: string, conceptId: string, limit = 3): TutorConceptFeedback[] {
    validateId(sessionId);
    validateId(conceptId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10) invalid();
    return storage(() =>
      this.db.read((sql) => {
        const steps: TutorConceptFeedback[] = [];
        const rows = sql.all(
          `SELECT ${STUDY_COLUMNS} FROM chat_study_steps AS s
          WHERE s.session_id = ? AND s.concept_id = ? AND s.read_only = 0
            AND s.phase = 'completed' AND s.outcome IN ('partial', 'incorrect')
            AND EXISTS (
              SELECT 1 FROM chat_tutor_effects AS e
              WHERE e.session_id = s.session_id AND e.step_id = s.id AND e.kind = 'assessment'
            )
          ORDER BY s.updated_at DESC, s.seq DESC LIMIT ?`,
          sessionId,
          conceptId,
          limit,
        );
        for (const row of rows) {
          if (steps.length >= limit) break;
          const step = studyStepFromRow(row, sessionId) ?? malformed();
          if (step.conceptId !== conceptId || step.phase !== 'completed') malformed();
          if (step.outcome !== 'partial' && step.outcome !== 'incorrect') malformed();
          const effectRow = sql.get(
            `SELECT e.effect AS tutorEffect, e.kind AS tutorKind, e.step_id AS tutorStepId
            FROM chat_tutor_effects AS e
            WHERE e.session_id = ? AND e.step_id = ? AND e.kind = 'assessment'
            ORDER BY e.seq DESC LIMIT 1`,
            sessionId,
            step.id,
          );
          if (!effectRow) continue;
          const effect = tutorEffectFromTableRow(effectRow);
          if (effect.kind !== 'assessment') malformed();
          steps.push({
            stepId: step.id,
            stepRevision: step.revision,
            outcome: step.outcome,
            rationale: effect.rationale,
            ...(effect.misconception === undefined ? {} : { misconception: effect.misconception }),
            assisted: effect.assisted,
          });
        }
        return steps;
      }),
    );
  }

  assertTurnAvailable(chat: ChatTurn): void {
    validateTurn(chat);
    storage(() =>
      this.db.read((sql) => checkAvailable(sql, chat, findSession(sql, chat.sessionId))),
    );
  }

  committedTurn(chat: ChatTurn): ChatTextMessage[] | undefined {
    validateTurn(chat);
    return storage(() => this.db.read((sql) => readTurn(sql, chat)));
  }

  /** Durably claims one authorized saved answer for a single tutor review dispatch. */
  claimTutorResponse(chat: ChatTurn): void {
    validateTurn(chat);
    const consent = this.consentId?.(chat.modelId);
    if (this.consentId && !consent) conflict('Review access is no longer available.');
    storage(() => this.db.write((sql) => claimTutorResponseTx(sql, chat, consent)));
  }

  commit(input: CommitInput): CommitResult {
    validateTurn(input.chat);
    const { reasoningLevel, contextUsedTokens } = input;
    if (
      reasoningLevel !== undefined &&
      (typeof reasoningLevel !== 'string' ||
        !reasoningLevel.trim() ||
        reasoningLevel.length > LLM_LABEL_MAX_LENGTH ||
        !stableText(reasoningLevel))
    )
      invalid();
    if (
      contextUsedTokens !== undefined &&
      (!Number.isSafeInteger(contextUsedTokens) || contextUsedTokens < 0)
    )
      invalid();
    if (
      typeof input.learnerText !== 'string' ||
      typeof input.assistantText !== 'string' ||
      typeof input.stopped !== 'boolean' ||
      (input.stopped && !input.assistantText.length)
    )
      invalid();
    if (
      input.tutor !== undefined &&
      (typeof input.tutor !== 'object' ||
        input.tutor === null ||
        typeof input.tutor.effect !== 'object' ||
        input.tutor.effect === null)
    )
      invalid('Invalid tutor effect.');
    return storage(() => this.db.write((sql) => appendTurn(sql, input)));
  }

  update(args: ChatSessionUpdate): ChatSessionSummary {
    if (!ChatSessionUpdateSchema.safeParse(args).success || !Object.values(args).every(stableText))
      invalid();
    return storage(() =>
      this.db.write((sql) => {
        const { summary } = requireSession(sql, args.sessionId);
        const ms = activity(sql);
        const goal = args.goal === undefined ? summary.goal : args.goal;
        sql.run(
          `UPDATE chat_sessions SET model_id = ?, reasoning_level = ?, goal = ?,
        updated_at = ?, last_activity_at = ? WHERE id = ?`,
          args.modelId,
          args.reasoningLevel ?? null,
          goal ?? null,
          ms,
          ms,
          args.sessionId,
        );
        return requireSession(sql, args.sessionId).summary;
      }),
    );
  }

  fork(args: ChatSessionFork): ChatSessionSummary {
    if (!ChatSessionForkSchema.safeParse(args).success || !Object.values(args).every(stableText))
      invalid();
    return storage(() => this.db.write((sql) => copyPrefix(sql, args)));
  }

  delete(id: string): boolean {
    validateId(id);
    return storage(() =>
      this.db.write((sql) => sql.run('DELETE FROM chat_sessions WHERE id = ?', id).changes > 0),
    );
  }

  activeStudyStep(sessionId?: string): StudyStep | undefined {
    if (sessionId !== undefined) {
      validateId(sessionId);
      return storage(() =>
        this.db.read((sql) => {
          if (!findSession(sql, sessionId)) return undefined;
          return activeStudyStepRow(sql, sessionId);
        }),
      );
    }
    return storage(() =>
      this.db.read((sql) => {
        const row = sql.get(
          `SELECT ${STUDY_COLUMNS} FROM chat_study_steps
          WHERE read_only = 0 AND phase NOT IN ('completed', 'skipped')
          ORDER BY (
            SELECT last_activity_at FROM chat_sessions WHERE id = chat_study_steps.session_id
          ) DESC, updated_at DESC, id LIMIT 1`,
        );
        if (!row) return undefined;
        return studyStepFromRow(row) ?? malformed();
      }),
    );
  }

  getStudyStep(stepId: string): StudyStep | undefined {
    validateId(stepId);
    return storage(() =>
      this.db.read((sql) => {
        const row = sql.get(`SELECT ${STUDY_COLUMNS} FROM chat_study_steps WHERE id = ?`, stepId);
        if (!row) return undefined;
        return studyStepFromRow(row) ?? malformed();
      }),
    );
  }

  saveStudyStep(
    step: StudyStep,
    operationId: string,
    selection?: StudySelection,
    binding?: string,
    onSave?: (sql: WriteSql) => void,
  ): StudySaveResult {
    validateId(step.sessionId);
    validateOperationId(operationId);
    validateBinding(binding);
    validateSelection(selection);
    if (onSave !== undefined && typeof onSave !== 'function') invalid();
    const normalized = normalizeStudyStep(step);
    if (!normalized) invalid();
    // Resolve synchronously before entering the write: nested database scopes are not allowed.
    const modelId =
      normalized.answer !== undefined ? parseAnswerBinding(binding)?.reviewModelId : undefined;
    const consent = modelId === undefined ? undefined : this.consentId?.(modelId);
    if (modelId && this.consentId && !consent) conflict('Review access is no longer available.');
    return storage(() =>
      this.db.write((sql) => {
        const saved = saveStudyStepTx(sql, normalized, operationId, selection, binding, consent);
        onSave?.(sql);
        return saved;
      }),
    );
  }

  reconcileStudyStep(step: StudyStep): StudySaveResult {
    validateId(step.sessionId);
    const normalized = normalizeStudyStep(step);
    if (!normalized) invalid();
    return storage(() => this.db.write((sql) => reconcileStudyStepTx(sql, normalized)));
  }

  studyOperation(sessionId: string, operationId: string): StudyStep | undefined {
    validateId(sessionId);
    validateOperationId(operationId);
    return storage(() =>
      this.db.read((sql) => {
        const op = readOperation(sql, sessionId, operationId);
        if (!op) return undefined;
        const card = readStudyCard(sql, sessionId, op.stepId);
        if (!card) malformed();
        return card.step;
      }),
    );
  }

  studyOperationBinding(sessionId: string, operationId: string): string | undefined {
    validateId(sessionId);
    validateOperationId(operationId);
    return storage(() =>
      this.db.read((sql) => readOperation(sql, sessionId, operationId)?.binding),
    );
  }

  skippedStudyTopics(sessionId: string): string[] {
    validateId(sessionId);
    return storage(() =>
      this.db.read((sql) => {
        const rows = sql.all(
          `SELECT topic FROM chat_study_skips WHERE session_id = ?
          GROUP BY topic ORDER BY min(rowid)`,
          sessionId,
        );
        const topics: string[] = [];
        for (const row of rows) {
          if (typeof row.topic !== 'string' || !stableText(row.topic)) malformed();
          topics.push(row.topic);
        }
        return topics;
      }),
    );
  }

  clearSkippedStudyTopics(sessionId: string): void {
    validateId(sessionId);
    storage(() =>
      this.db.write((sql) => {
        sql.run('DELETE FROM chat_study_skips WHERE session_id = ?', sessionId);
      }),
    );
  }

  unresolvedStudySteps(): StudyStep[] {
    return storage(() =>
      this.db.read((sql) => {
        const steps: StudyStep[] = [];
        const rows = sql.all(
          `SELECT ${STUDY_COLUMNS} FROM chat_study_steps
          WHERE read_only = 0 AND phase NOT IN ('completed', 'skipped')
          ORDER BY (
            SELECT last_activity_at FROM chat_sessions WHERE id = chat_study_steps.session_id
          ) DESC, updated_at DESC, id`,
        );
        for (const row of rows) steps.push(studyStepFromRow(row) ?? malformed());
        return steps;
      }),
    );
  }

  /** All active exercise steps, used to gate answer inspection or edits while work is open. */
  activeExercises(): StudyStep[] {
    return this.unresolvedStudySteps().filter((step) => step.exercise !== undefined);
  }
}
