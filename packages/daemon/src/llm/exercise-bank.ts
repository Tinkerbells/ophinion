// Durable, versioned exercise bank. Revisions are immutable; selection and preview projections
// never include unseen keys. Private one-off questions stay bound to their session until approved.

import { randomUUID } from 'node:crypto';
import {
  EXERCISE_BANK_LIST_MAX,
  EXERCISE_CURSOR_MAX_LENGTH,
  EXERCISE_GENERATION_COUNT_MAX,
  EXERCISE_ITEMS_MAX,
  EXERCISE_MODES,
  ExercisePinSchema,
  type ExerciseDraft,
  type ExerciseFormat,
  type ExerciseMode,
  type ExerciseOrigin,
  type ExercisePin,
  type ExercisePreview,
  type ExerciseResult,
  type ExerciseStatus,
  type ExerciseSummary,
} from '@ophinion/protocol/llm';
import type { DaemonDatabase, ReadSql, WriteSql } from '../database/index.js';
import type { LearningCore } from '../learning/core.js';
import {
  EXERCISE_BANK_DOMAIN_CODES,
  exerciseConflictError,
  exerciseInternalError,
  exerciseInvalidError,
  exerciseNotFoundError,
  normalizeExerciseDraft,
  normalizeIdentifier,
  normalizeOperationId,
  normalizeOptionalIdentifier,
  sameExerciseDraft,
  type RedactText,
} from './exercise-bank-validation.js';
import { canonicalJson, sha256Hex } from './task-store.js';

export { exerciseBankModule } from './exercise-bank-schema.js';

export interface ExerciseBankOptions {
  database: DaemonDatabase;
  learning: Pick<LearningCore, 'studyConceptVersion' | 'conceptView' | 'studyEligible'>;
  redactText: (text: string) => string;
}

export interface SelectExerciseOptions {
  conceptId?: string;
  mode?: ExerciseMode;
  count: number;
  repeat: boolean;
  exclude?: ExercisePin[];
  guided?: boolean;
}

interface QuestionRow {
  id: string;
  created_at: number;
  source_withdrawn: number;
  withdrawn_at: number | null;
}

interface RevisionRow {
  question_id: string;
  revision: number;
  concept_id: string;
  concept_version: string;
  mode: string;
  format: string;
  prompt: string;
  options_json: string | null;
  key_json: string | null;
  reference: string;
  reasoning_json: string | null;
  hint: string | null;
  worked: string | null;
  scaffold: string | null;
  source: string | null;
  origin: string;
  status: string;
  exposed: number;
  inspected: number;
  inspected_at: number | null;
  disputed_at: number | null;
  solution_exposed: number;
  fingerprint: string;
  private_session_id: string | null;
  created_at: number;
  updated_at: number;
}

interface ListRevisionRow extends RevisionRow {
  question_created_at: number;
  question_source_withdrawn: number;
}

interface OperationRow {
  kind: string;
  payload_hash: string;
  result_json: string;
}

const MAX_EXPOSE_PINS = 64;
const MAX_EXCLUDE_PINS = 64;
const MAX_SESSION_ID_LENGTH = 128;
const SELECT_SCAN_CHUNK = 64;

const REVISION_COLUMNS = `
  r.question_id AS question_id, r.revision AS revision, r.concept_id AS concept_id,
  r.concept_version AS concept_version, r.mode AS mode, r.format AS format,
  r.prompt AS prompt, r.options_json AS options_json, r.key_json AS key_json,
  r.reference AS reference, r.reasoning_json AS reasoning_json, r.hint AS hint,
  r.worked AS worked, r.scaffold AS scaffold, r.source AS source, r.origin AS origin,
  r.status AS status, r.exposed AS exposed, r.inspected AS inspected,
  r.inspected_at AS inspected_at, r.disputed_at AS disputed_at,
  r.solution_exposed AS solution_exposed, r.fingerprint AS fingerprint,
  r.private_session_id AS private_session_id, r.created_at AS created_at,
  r.updated_at AS updated_at
`;

interface KeyedRecord {
  [key: string]: unknown;
}

function isPlainRecord(value: unknown): value is KeyedRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePin(raw: unknown): ExercisePin {
  const parsed = ExercisePinSchema.safeParse(raw);
  if (!parsed.success) {
    throw exerciseInvalidError('Invalid exercise request: pin is invalid.');
  }
  return parsed.data;
}

function parsePins(raw: unknown, maxCount: number): ExercisePin[] {
  if (!Array.isArray(raw)) {
    throw exerciseInvalidError('Invalid exercise request: pins must be a list.');
  }
  if (raw.length > maxCount) {
    throw exerciseInvalidError('Invalid exercise request: too many pins.');
  }
  return raw.map(parsePin);
}

function parseMode(raw: unknown): ExerciseMode | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !(EXERCISE_MODES as readonly string[]).includes(raw)) {
    throw exerciseInvalidError('Invalid exercise request: unsupported mode.');
  }
  return raw as ExerciseMode;
}

function parseSelectOptions(raw: unknown): SelectExerciseOptions {
  if (!isPlainRecord(raw)) {
    throw exerciseInvalidError('Invalid exercise request: selection options must be an object.');
  }
  for (const key of Object.keys(raw)) {
    if (
      key !== 'conceptId' &&
      key !== 'mode' &&
      key !== 'count' &&
      key !== 'repeat' &&
      key !== 'exclude' &&
      key !== 'guided'
    ) {
      throw exerciseInvalidError(`Invalid exercise request: unknown selection field "${key}".`);
    }
  }
  const count = raw.count;
  if (
    typeof count !== 'number' ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    count > EXERCISE_ITEMS_MAX
  ) {
    throw exerciseInvalidError('Invalid exercise request: selection count is out of bounds.');
  }
  const repeat = raw.repeat;
  if (repeat !== undefined && typeof repeat !== 'boolean') {
    throw exerciseInvalidError('Invalid exercise request: repeat must be a boolean.');
  }
  const guided = raw.guided;
  if (guided !== undefined && typeof guided !== 'boolean') {
    throw exerciseInvalidError('Invalid exercise request: guided must be a boolean.');
  }
  const conceptId = normalizeOptionalIdentifier(raw.conceptId, 'conceptId');
  const mode = parseMode(raw.mode);
  const exclude = raw.exclude === undefined ? undefined : parsePins(raw.exclude, MAX_EXCLUDE_PINS);
  return {
    ...(conceptId === undefined ? {} : { conceptId }),
    ...(mode === undefined ? {} : { mode }),
    count,
    repeat: repeat === true,
    ...(exclude === undefined ? {} : { exclude }),
    ...(guided === undefined ? {} : { guided }),
  };
}

function parseStoredStringArray(value: string | null): string[] | undefined {
  if (value === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw exerciseInternalError('Stored exercise revision is malformed.');
  }
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
    throw exerciseInternalError('Stored exercise revision is malformed.');
  }
  return parsed;
}

function parseStoredNumberArray(value: string | null): number[] | undefined {
  if (value === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw exerciseInternalError('Stored exercise revision is malformed.');
  }
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry) => typeof entry === 'number' && Number.isSafeInteger(entry))
  ) {
    throw exerciseInternalError('Stored exercise revision is malformed.');
  }
  return parsed;
}

function draftFromRow(row: RevisionRow): ExerciseDraft {
  const options = parseStoredStringArray(row.options_json);
  const key = parseStoredNumberArray(row.key_json);
  const reasoning = parseStoredStringArray(row.reasoning_json);
  return {
    conceptId: row.concept_id,
    mode: row.mode as ExerciseMode,
    format: row.format as ExerciseFormat,
    prompt: row.prompt,
    ...(options === undefined ? {} : { options }),
    ...(key === undefined ? {} : { key }),
    reference: row.reference,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(row.hint === null ? {} : { hint: row.hint }),
    ...(row.worked === null ? {} : { worked: row.worked }),
    ...(row.scaffold === null ? {} : { scaffold: row.scaffold }),
    ...(row.source === null ? {} : { source: row.source }),
  };
}

const WITHDRAWN_SOURCE_PLACEHOLDER = 'Source withdrawn';

function withdrawnSummary(summary: ExerciseSummary): ExerciseSummary {
  return {
    questionId: summary.questionId,
    questionRevision: summary.questionRevision,
    conceptId: summary.conceptId,
    mode: summary.mode,
    format: summary.format,
    prompt: WITHDRAWN_SOURCE_PLACEHOLDER,
    origin: summary.origin,
    ...(summary.origin === 'sourced' ? { source: WITHDRAWN_SOURCE_PLACEHOLDER } : {}),
    status: 'retired',
    exposed: summary.exposed,
  };
}

function summaryFromRow(
  row: RevisionRow,
  status: ExerciseStatus,
  exposed: boolean,
): ExerciseSummary {
  return {
    questionId: row.question_id,
    questionRevision: row.revision,
    conceptId: row.concept_id,
    mode: row.mode as ExerciseMode,
    format: row.format as ExerciseFormat,
    prompt: row.prompt,
    origin: row.origin as ExerciseOrigin,
    ...(row.source === null ? {} : { source: row.source }),
    status,
    exposed,
  };
}

function previewFromRow(
  row: RevisionRow,
  status: ExerciseStatus,
  exposed: boolean,
): ExercisePreview {
  return {
    ...summaryFromRow(row, status, exposed),
    draft: draftFromRow(row),
  };
}

function hashOperationPayload(kind: 'save' | 'generate', payload: Record<string, unknown>): string {
  try {
    return sha256Hex(canonicalJson({ kind, ...payload }));
  } catch {
    throw exerciseInvalidError('Invalid exercise request payload.');
  }
}

function encodeListCursor(createdAt: number, questionId: string): string {
  return Buffer.from(JSON.stringify([createdAt, questionId]), 'utf8').toString('base64url');
}

function decodeListCursor(cursor: string): { createdAt: number; questionId: string } | undefined {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 2 ||
      typeof decoded[0] !== 'number' ||
      !Number.isSafeInteger(decoded[0]) ||
      typeof decoded[1] !== 'string' ||
      decoded[1].length === 0
    ) {
      return undefined;
    }
    return { createdAt: decoded[0], questionId: decoded[1] };
  } catch {
    return undefined;
  }
}

function parseStoredOperationResult<T>(resultJson: string): T {
  try {
    return JSON.parse(resultJson) as T;
  } catch {
    throw exerciseInternalError('Stored exercise operation result is malformed.');
  }
}

export class ExerciseBank {
  private readonly database: DaemonDatabase;
  private readonly learning: ExerciseBankOptions['learning'];
  private readonly redactText: RedactText;
  private lastTimestamp = 0;

  constructor(options: ExerciseBankOptions) {
    this.database = options.database;
    this.learning = options.learning;
    this.redactText = options.redactText;
  }

  private nowMs(): number {
    const now = Date.now();
    this.lastTimestamp = Math.max(now, this.lastTimestamp + 1);
    return this.lastTimestamp;
  }

  private questionById(sql: ReadSql, questionId: string): QuestionRow | undefined {
    return sql.get<QuestionRow>(
      `SELECT id, created_at, source_withdrawn, withdrawn_at
       FROM exercise_questions WHERE id = ?`,
      questionId,
    );
  }

  private revisionByPin(sql: ReadSql, pin: ExercisePin): RevisionRow | undefined {
    return sql.get<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM exercise_revisions r
       WHERE r.question_id = ? AND r.revision = ?`,
      pin.questionId,
      pin.questionRevision,
    );
  }

  private latestRevisionFor(sql: ReadSql, questionId: string): RevisionRow | undefined {
    return sql.get<RevisionRow>(
      `SELECT ${REVISION_COLUMNS} FROM exercise_revisions r
       WHERE r.question_id = ? ORDER BY r.revision DESC LIMIT 1`,
      questionId,
    );
  }

  private effectiveStatus(row: RevisionRow, sourceWithdrawn: number): ExerciseStatus {
    if (sourceWithdrawn === 1 || row.status === 'retired') return 'retired';
    if (row.status === 'disputed') return 'disputed';
    const view = this.learning.conceptView(row.concept_id);
    const version = this.learning.studyConceptVersion(row.concept_id);
    if (view === null || version === undefined || version !== row.concept_version) {
      return 'stale';
    }
    return row.status as ExerciseStatus;
  }

  private requireCurrentConceptVersion(conceptId: string): string {
    const view = this.learning.conceptView(conceptId);
    const version = this.learning.studyConceptVersion(conceptId);
    if (view === null || version === undefined) {
      throw exerciseInvalidError(
        'The linked concept does not exist.',
        EXERCISE_BANK_DOMAIN_CODES.conceptMissing,
      );
    }
    return version;
  }

  private assertFingerprintAvailable(
    sql: ReadSql,
    fingerprint: string,
    exceptQuestionId?: string,
  ): void {
    const existing = sql.get<{ question_id: string }>(
      `SELECT question_id FROM exercise_revisions
       WHERE fingerprint = ? AND status <> 'retired' LIMIT 1`,
      fingerprint,
    );
    if (existing !== undefined && existing.question_id !== exceptQuestionId) {
      throw exerciseConflictError(
        'Exercise draft duplicates an existing question.',
        EXERCISE_BANK_DOMAIN_CODES.duplicate,
      );
    }
  }

  private readOperation(
    sql: ReadSql,
    sessionKey: string,
    operationId: string,
    kind: 'save' | 'generate',
    payloadHash: string,
  ): string | undefined {
    const row = sql.get<OperationRow>(
      `SELECT kind, payload_hash, result_json FROM exercise_bank_operations
       WHERE session_id = ? AND operation_id = ?`,
      sessionKey,
      operationId,
    );
    if (row === undefined) return undefined;
    if (row.kind !== kind || row.payload_hash !== payloadHash) {
      throw exerciseConflictError(
        'Operation identifier was reused with a different exercise request.',
        EXERCISE_BANK_DOMAIN_CODES.operationConflict,
      );
    }
    return row.result_json;
  }

  private writeOperation(
    sql: WriteSql,
    sessionKey: string,
    operationId: string,
    kind: 'save' | 'generate',
    payloadHash: string,
    resultJson: string,
    now: number,
  ): void {
    sql.run(
      `INSERT INTO exercise_bank_operations
         (session_id, operation_id, kind, payload_hash, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      sessionKey,
      operationId,
      kind,
      payloadHash,
      resultJson,
      now,
    );
  }

  private insertQuestion(sql: WriteSql, questionId: string, now: number): void {
    sql.run(
      `INSERT INTO exercise_questions (id, created_at, source_withdrawn, withdrawn_at)
       VALUES (?, ?, 0, NULL)`,
      questionId,
      now,
    );
  }

  private insertRevision(sql: WriteSql, row: RevisionRow): void {
    sql.run(
      `INSERT INTO exercise_revisions (
         question_id, revision, concept_id, concept_version, mode, format, prompt,
         options_json, key_json, reference, reasoning_json, hint, worked, scaffold, source,
         origin, status, exposed, inspected, inspected_at, disputed_at, solution_exposed,
         fingerprint, private_session_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.question_id,
      row.revision,
      row.concept_id,
      row.concept_version,
      row.mode,
      row.format,
      row.prompt,
      row.options_json,
      row.key_json,
      row.reference,
      row.reasoning_json,
      row.hint,
      row.worked,
      row.scaffold,
      row.source,
      row.origin,
      row.status,
      row.exposed,
      row.inspected,
      row.inspected_at,
      row.disputed_at,
      row.solution_exposed,
      row.fingerprint,
      row.private_session_id,
      row.created_at,
      row.updated_at,
    );
  }

  private rowForDraft(input: {
    questionId: string;
    revision: number;
    conceptVersion: string;
    draft: ExerciseDraft;
    origin: ExerciseOrigin;
    fingerprint: string;
    status: 'approved' | 'candidate' | 'private';
    exposed: number;
    inspected?: number;
    inspectedAt?: number | null;
    solutionExposed?: number;
    privateSessionId: string | null;
    now: number;
  }): RevisionRow {
    const { draft } = input;
    return {
      question_id: input.questionId,
      revision: input.revision,
      concept_id: draft.conceptId,
      concept_version: input.conceptVersion,
      mode: draft.mode,
      format: draft.format,
      prompt: draft.prompt,
      options_json: draft.options === undefined ? null : JSON.stringify(draft.options),
      key_json: draft.key === undefined ? null : JSON.stringify(draft.key),
      reference: draft.reference,
      reasoning_json: draft.reasoning === undefined ? null : JSON.stringify(draft.reasoning),
      hint: draft.hint ?? null,
      worked: draft.worked ?? null,
      scaffold: draft.scaffold ?? null,
      source: draft.source ?? null,
      origin: input.origin,
      status: input.status,
      exposed: input.exposed,
      inspected: input.inspected ?? 0,
      inspected_at: input.inspectedAt ?? null,
      disputed_at: null,
      solution_exposed: input.solutionExposed ?? 0,
      fingerprint: input.fingerprint,
      private_session_id: input.privateSessionId,
      created_at: input.now,
      updated_at: input.now,
    };
  }

  list(conceptId?: string, before?: string, sessionId?: string): ExerciseResult {
    const conceptFilter = normalizeOptionalIdentifier(conceptId, 'conceptId');
    const cursorInput = normalizeOptionalIdentifier(before, 'before', EXERCISE_CURSOR_MAX_LENGTH);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    return this.database.read((sql) => {
      let cursor: { createdAt: number; questionId: string } | undefined;
      if (cursorInput !== undefined) {
        cursor = decodeListCursor(cursorInput);
        if (cursor === undefined) {
          const question = this.questionById(sql, cursorInput);
          if (question === undefined) {
            throw exerciseInvalidError('Invalid exercise list cursor.');
          }
          cursor = { createdAt: question.created_at, questionId: cursorInput };
        }
      }
      const clauses = [
        'r.revision = (SELECT MAX(r2.revision) FROM exercise_revisions r2 WHERE r2.question_id = r.question_id)',
        'q.source_withdrawn = 0',
      ];
      const params: (string | number)[] = [];
      if (conceptFilter !== undefined) {
        clauses.push('r.concept_id = ?');
        params.push(conceptFilter);
      }
      if (session === undefined) {
        clauses.push('r.private_session_id IS NULL');
      } else {
        clauses.push('(r.private_session_id IS NULL OR r.private_session_id = ?)');
        params.push(session);
      }
      if (cursor !== undefined) {
        clauses.push('(q.created_at < ? OR (q.created_at = ? AND r.question_id > ?))');
        params.push(cursor.createdAt, cursor.createdAt, cursor.questionId);
      }
      params.push(EXERCISE_BANK_LIST_MAX + 1);
      const rows = sql.all<ListRevisionRow>(
        `SELECT ${REVISION_COLUMNS},
                q.created_at AS question_created_at,
                q.source_withdrawn AS question_source_withdrawn
         FROM exercise_revisions r
         JOIN exercise_questions q ON q.id = r.question_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY q.created_at DESC, r.question_id ASC
         LIMIT ?`,
        ...params,
      );
      const hasMore = rows.length > EXERCISE_BANK_LIST_MAX;
      const page = hasMore ? rows.slice(0, EXERCISE_BANK_LIST_MAX) : rows;
      const questions = page.map((row) =>
        summaryFromRow(
          row,
          this.effectiveStatus(row, row.question_source_withdrawn),
          row.exposed === 1,
        ),
      );
      const result: ExerciseResult = { questions };
      const last = page.at(-1);
      if (hasMore && last !== undefined) {
        result.before = encodeListCursor(last.question_created_at, last.question_id);
      }
      return result;
    });
  }

  inspect(pin: ExercisePin, sessionId?: string): ExercisePreview {
    const parsedPin = parsePin(pin);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    return this.database.write((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined) throw exerciseNotFoundError();
      const question = this.questionById(sql, parsedPin.questionId);
      if (question === undefined || question.source_withdrawn === 1) {
        throw exerciseNotFoundError();
      }
      if (
        row.private_session_id !== null &&
        (session === undefined || session !== row.private_session_id)
      ) {
        throw exerciseNotFoundError();
      }
      const now = this.nowMs();
      sql.run(
        `UPDATE exercise_revisions
         SET exposed = 1, inspected = 1, inspected_at = ?, updated_at = ?
         WHERE question_id = ? AND revision = ?`,
        now,
        now,
        parsedPin.questionId,
        parsedPin.questionRevision,
      );
      const updated: RevisionRow = {
        ...row,
        exposed: 1,
        inspected: 1,
        inspected_at: now,
        updated_at: now,
      };
      return previewFromRow(
        updated,
        this.effectiveStatus(updated, question.source_withdrawn),
        true,
      );
    });
  }

  approve(pin: ExercisePin, sessionId?: string): ExerciseSummary {
    const parsedPin = parsePin(pin);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    return this.database.write((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined) throw exerciseNotFoundError();
      const question = this.questionById(sql, parsedPin.questionId);
      if (question === undefined) throw exerciseNotFoundError();
      if (question.source_withdrawn === 1) {
        throw exerciseConflictError(
          'A withdrawn exercise source cannot be approved.',
          EXERCISE_BANK_DOMAIN_CODES.withdrawn,
        );
      }
      if (
        row.private_session_id !== null &&
        (session === undefined || session !== row.private_session_id)
      ) {
        throw exerciseNotFoundError();
      }
      const status = this.effectiveStatus(row, question.source_withdrawn);
      if (status === 'stale') {
        throw exerciseConflictError(
          'This exercise is stale for its linked concept.',
          EXERCISE_BANK_DOMAIN_CODES.conceptStale,
        );
      }
      if (status === 'retired') {
        throw exerciseConflictError(
          'A retired exercise cannot be approved.',
          EXERCISE_BANK_DOMAIN_CODES.invalidState,
        );
      }
      if (row.status === 'approved' && row.private_session_id === null) {
        return summaryFromRow(row, 'approved', row.exposed === 1);
      }
      if (row.status !== 'candidate' && row.status !== 'private' && row.status !== 'disputed') {
        throw exerciseConflictError(
          'This exercise cannot be approved.',
          EXERCISE_BANK_DOMAIN_CODES.invalidState,
        );
      }
      const inspectionCurrent =
        row.inspected === 1 &&
        row.inspected_at !== null &&
        (row.status !== 'disputed' ||
          row.disputed_at === null ||
          row.inspected_at > row.disputed_at);
      if (!inspectionCurrent) {
        throw exerciseConflictError(
          row.status === 'disputed'
            ? 'Inspect this disputed exercise revision again before approving it.'
            : 'Inspect this exercise revision before approving it.',
          EXERCISE_BANK_DOMAIN_CODES.inspectionRequired,
        );
      }
      const now = this.nowMs();
      sql.run(
        `UPDATE exercise_revisions
         SET status = 'approved', private_session_id = NULL, updated_at = ?
         WHERE question_id = ? AND revision = ?`,
        now,
        parsedPin.questionId,
        parsedPin.questionRevision,
      );
      const updated: RevisionRow = {
        ...row,
        status: 'approved',
        private_session_id: null,
        updated_at: now,
      };
      return summaryFromRow(updated, 'approved', updated.exposed === 1);
    });
  }

  save(
    operationId: string,
    draft: ExerciseDraft,
    pin?: ExercisePin,
    sessionId?: string,
  ): ExerciseSummary {
    const opId = normalizeOperationId(operationId);
    const parsedPin = pin === undefined ? undefined : parsePin(pin);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    const payloadHash = hashOperationPayload('save', {
      draft,
      pin: pin ?? null,
      sessionId: session ?? null,
    });
    const sessionKey = session ?? '';
    return this.database.write((sql) => {
      const replay = this.readOperation(sql, sessionKey, opId, 'save', payloadHash);
      if (replay !== undefined) {
        const summary = parseStoredOperationResult<ExerciseSummary>(replay);
        return this.sanitizeReplaySummary(sql, summary);
      }
      const now = this.nowMs();
      const summary =
        parsedPin === undefined
          ? this.saveNew(sql, draft, now)
          : this.saveExisting(sql, parsedPin, draft, session, now);
      this.writeOperation(sql, sessionKey, opId, 'save', payloadHash, JSON.stringify(summary), now);
      return summary;
    });
  }

  private saveNew(sql: WriteSql, rawDraft: ExerciseDraft, now: number): ExerciseSummary {
    const normalized = normalizeExerciseDraft(rawDraft, this.redactText);
    const conceptVersion = this.requireCurrentConceptVersion(normalized.draft.conceptId);
    this.assertFingerprintAvailable(sql, normalized.fingerprint);
    const questionId = randomUUID();
    this.insertQuestion(sql, questionId, now);
    const row = this.rowForDraft({
      questionId,
      revision: 1,
      conceptVersion,
      draft: normalized.draft,
      origin: normalized.origin,
      fingerprint: normalized.fingerprint,
      status: 'approved',
      exposed: 0,
      privateSessionId: null,
      now,
    });
    this.insertRevision(sql, row);
    return summaryFromRow(row, 'approved', false);
  }

  private sanitizeReplaySummary(sql: ReadSql, summary: ExerciseSummary): ExerciseSummary {
    const question = this.questionById(sql, summary.questionId);
    if (question?.source_withdrawn === 1) return withdrawnSummary(summary);
    return summary;
  }

  private saveExisting(
    sql: WriteSql,
    pin: ExercisePin,
    rawDraft: ExerciseDraft,
    session: string | undefined,
    now: number,
  ): ExerciseSummary {
    const latest = this.latestRevisionFor(sql, pin.questionId);
    if (latest === undefined) throw exerciseNotFoundError();
    if (latest.revision !== pin.questionRevision) {
      throw exerciseConflictError(
        'This exercise revision is no longer current.',
        EXERCISE_BANK_DOMAIN_CODES.staleRevision,
      );
    }
    const question = this.questionById(sql, pin.questionId);
    if (question === undefined) throw exerciseNotFoundError();
    if (question.source_withdrawn === 1) {
      throw exerciseConflictError(
        'This exercise source has been withdrawn.',
        EXERCISE_BANK_DOMAIN_CODES.withdrawn,
      );
    }
    if (latest.private_session_id !== null) {
      if (session === undefined || session !== latest.private_session_id) {
        throw exerciseNotFoundError();
      }
      throw exerciseConflictError(
        'Review and approve this private exercise before saving it to the bank.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    if (latest.status === 'retired') {
      throw exerciseConflictError(
        'A retired exercise cannot be edited.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    if (latest.status === 'candidate') {
      throw exerciseConflictError(
        'Review and approve this candidate before editing it.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    if (latest.status === 'disputed') {
      throw exerciseConflictError(
        'Resolve the dispute before editing this exercise.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    if (latest.status !== 'approved') {
      throw exerciseConflictError(
        'This exercise cannot be edited.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    const normalized = normalizeExerciseDraft(rawDraft, this.redactText, {
      existingOrigin: latest.origin as ExerciseOrigin,
    });
    if (normalized.draft.conceptId !== latest.concept_id) {
      throw exerciseConflictError(
        'An exercise revision must keep its linked concept.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    const conceptVersion = this.requireCurrentConceptVersion(latest.concept_id);
    this.assertFingerprintAvailable(sql, normalized.fingerprint, latest.question_id);
    if (
      latest.concept_version === conceptVersion &&
      sameExerciseDraft(draftFromRow(latest), normalized.draft)
    ) {
      throw exerciseConflictError(
        'Exercise draft duplicates this question revision.',
        EXERCISE_BANK_DOMAIN_CODES.duplicate,
      );
    }
    const row = this.rowForDraft({
      questionId: latest.question_id,
      revision: latest.revision + 1,
      conceptVersion,
      draft: normalized.draft,
      origin: normalized.origin,
      fingerprint: normalized.fingerprint,
      status: 'approved',
      exposed: latest.exposed === 1 ? 1 : 0,
      inspected: latest.inspected,
      inspectedAt: latest.inspected_at,
      solutionExposed: latest.solution_exposed,
      privateSessionId: null,
      now,
    });
    this.insertRevision(sql, row);
    return summaryFromRow(row, 'approved', row.exposed === 1);
  }

  generate(
    operationId: string,
    drafts: ExerciseDraft[],
    oneOff: boolean,
    sessionId?: string,
  ): ExercisePin[] {
    const opId = normalizeOperationId(operationId);
    if (typeof oneOff !== 'boolean') {
      throw exerciseInvalidError('Invalid exercise request: oneOff must be a boolean.');
    }
    if (
      !Array.isArray(drafts) ||
      drafts.length < 1 ||
      drafts.length > EXERCISE_GENERATION_COUNT_MAX
    ) {
      throw exerciseInvalidError(
        `Invalid exercise request: drafts must contain 1-${EXERCISE_GENERATION_COUNT_MAX} questions.`,
      );
    }
    if (oneOff) {
      if (sessionId === undefined) {
        throw exerciseInvalidError('A private one-off exercise requires a session identifier.');
      }
    }
    const session = oneOff
      ? normalizeIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH)
      : normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    const payloadHash = hashOperationPayload('generate', {
      drafts,
      oneOff,
      sessionId: session ?? null,
    });
    const sessionKey = session ?? '';
    return this.database.write((sql) => {
      const replay = this.readOperation(sql, sessionKey, opId, 'generate', payloadHash);
      if (replay !== undefined) return parseStoredOperationResult<ExercisePin[]>(replay);
      const normalized = drafts.map((draft) =>
        normalizeExerciseDraft(draft, this.redactText, { requestedOrigin: 'generated' }),
      );
      const seen = new Set<string>();
      for (const entry of normalized) {
        if (seen.has(entry.fingerprint)) {
          throw exerciseConflictError(
            'Exercise draft duplicates another draft in this batch.',
            EXERCISE_BANK_DOMAIN_CODES.duplicate,
          );
        }
        seen.add(entry.fingerprint);
        this.assertFingerprintAvailable(sql, entry.fingerprint);
      }
      const conceptVersions = normalized.map((entry) =>
        this.requireCurrentConceptVersion(entry.draft.conceptId),
      );
      const now = this.nowMs();
      const pins: ExercisePin[] = [];
      for (let index = 0; index < normalized.length; index += 1) {
        const entry = normalized[index];
        const conceptVersion = conceptVersions[index];
        if (entry === undefined || conceptVersion === undefined) continue;
        const questionId = randomUUID();
        this.insertQuestion(sql, questionId, now);
        const row = this.rowForDraft({
          questionId,
          revision: 1,
          conceptVersion,
          draft: entry.draft,
          origin: entry.origin,
          fingerprint: entry.fingerprint,
          status: oneOff ? 'private' : 'candidate',
          exposed: 0,
          privateSessionId: oneOff ? (session ?? null) : null,
          now,
        });
        this.insertRevision(sql, row);
        pins.push({ questionId, questionRevision: 1 });
      }
      const resultJson = JSON.stringify(pins);
      this.writeOperation(sql, sessionKey, opId, 'generate', payloadHash, resultJson, now);
      return pins;
    });
  }

  retire(pin: ExercisePin, sessionId?: string): ExerciseSummary {
    const parsedPin = parsePin(pin);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    return this.database.write((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined) throw exerciseNotFoundError();
      const question = this.questionById(sql, parsedPin.questionId);
      if (question === undefined) throw exerciseNotFoundError();
      if (
        row.private_session_id !== null &&
        (session === undefined || session !== row.private_session_id)
      ) {
        throw exerciseNotFoundError();
      }
      const sourced =
        row.origin === 'sourced' ||
        sql.get<{ found: number }>(
          `SELECT 1 AS found FROM exercise_revisions
           WHERE question_id = ? AND origin = 'sourced' LIMIT 1`,
          parsedPin.questionId,
        ) !== undefined;
      const now = this.nowMs();
      sql.run(
        `UPDATE exercise_revisions SET status = 'retired', updated_at = ?
         WHERE question_id = ?`,
        now,
        parsedPin.questionId,
      );
      if (sourced) {
        sql.run(
          `UPDATE exercise_questions
           SET source_withdrawn = 1, withdrawn_at = COALESCE(withdrawn_at, ?)
           WHERE id = ?`,
          now,
          parsedPin.questionId,
        );
      }
      const updated: RevisionRow = { ...row, status: 'retired', updated_at: now };
      const withdrawn = sourced ? 1 : question.source_withdrawn;
      const summary = summaryFromRow(
        updated,
        this.effectiveStatus(updated, withdrawn),
        row.exposed === 1,
      );
      return withdrawn === 1 ? withdrawnSummary(summary) : summary;
    });
  }

  private applyDispute(sql: WriteSql, row: RevisionRow, now: number): void {
    const question = this.questionById(sql, row.question_id);
    if (question === undefined) throw exerciseNotFoundError();
    if (question.source_withdrawn === 1) {
      throw exerciseConflictError(
        'A withdrawn exercise source cannot be disputed.',
        EXERCISE_BANK_DOMAIN_CODES.withdrawn,
      );
    }
    if (row.status === 'retired') {
      throw exerciseConflictError(
        'A retired exercise cannot be disputed.',
        EXERCISE_BANK_DOMAIN_CODES.invalidState,
      );
    }
    if (row.status === 'disputed') return;
    sql.run(
      `UPDATE exercise_revisions
       SET status = 'disputed', disputed_at = ?, updated_at = ?
       WHERE question_id = ? AND revision = ?`,
      now,
      now,
      row.question_id,
      row.revision,
    );
  }

  dispute(pin: ExercisePin, sessionId?: string): void {
    const parsedPin = parsePin(pin);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    this.database.write((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined) throw exerciseNotFoundError();
      if (
        row.private_session_id !== null &&
        (session === undefined || session !== row.private_session_id)
      ) {
        throw exerciseNotFoundError();
      }
      this.applyDispute(sql, row, this.nowMs());
    });
  }

  /** Transactional dispute hook for callers already inside a database write transaction. */
  disputeIn(sql: WriteSql, pin: ExercisePin): void {
    const parsedPin = parsePin(pin);
    const row = this.revisionByPin(sql, parsedPin);
    if (row === undefined) throw exerciseNotFoundError();
    this.applyDispute(sql, row, this.nowMs());
  }

  private selectWhere(options: SelectExerciseOptions): {
    where: string;
    params: (string | number)[];
  } {
    const clauses = [
      'r.revision = (SELECT MAX(r2.revision) FROM exercise_revisions r2 WHERE r2.question_id = r.question_id)',
      "r.status = 'approved'",
      'r.private_session_id IS NULL',
      'q.source_withdrawn = 0',
    ];
    const params: (string | number)[] = [];
    if (options.conceptId !== undefined) {
      clauses.push('r.concept_id = ?');
      params.push(options.conceptId);
    }
    if (options.mode !== undefined) {
      clauses.push('r.mode = ?');
      params.push(options.mode);
    }
    if (!options.repeat) clauses.push('r.exposed = 0');
    return { where: clauses.join(' AND '), params };
  }

  private scanSelectChunk(
    sql: ReadSql,
    where: string,
    params: readonly (string | number)[],
    guidedExpr: string,
    offset: number,
  ): ListRevisionRow[] {
    return sql.all<ListRevisionRow>(
      `SELECT ${REVISION_COLUMNS},
              q.created_at AS question_created_at,
              q.source_withdrawn AS question_source_withdrawn,
              ${guidedExpr} AS guided_rank
       FROM exercise_revisions r
       JOIN exercise_questions q ON q.id = r.question_id
       WHERE ${where}
       ORDER BY r.exposed ASC, guided_rank ASC, r.created_at ASC, r.question_id ASC
       LIMIT ? OFFSET ?`,
      ...params,
      SELECT_SCAN_CHUNK,
      offset,
    );
  }

  private appendEligibleRows(
    rows: readonly ListRevisionRow[],
    options: SelectExerciseOptions,
    excludedPins: ReadonlySet<string>,
    excludedQuestionIds: ReadonlySet<string> | undefined,
    selected: ListRevisionRow[],
  ): void {
    for (const row of rows) {
      if (selected.length >= options.count) return;
      if (excludedQuestionIds?.has(row.question_id) === true) continue;
      if (excludedPins.has(`${row.question_id}\u0000${row.revision}`)) continue;
      if (this.effectiveStatus(row, row.question_source_withdrawn) !== 'approved') continue;
      if (!this.learning.studyEligible(row.concept_id)) continue;
      selected.push(row);
    }
  }

  private collectSelectedRows(
    sql: ReadSql,
    options: SelectExerciseOptions,
    where: string,
    params: readonly (string | number)[],
    guidedExpr: string,
    excludedQuestionIds: ReadonlySet<string> | undefined,
  ): ListRevisionRow[] {
    const excludedPins = new Set(
      (options.exclude ?? []).map((pin) => `${pin.questionId}\u0000${pin.questionRevision}`),
    );
    const selected: ListRevisionRow[] = [];
    let offset = 0;
    while (selected.length < options.count) {
      const rows = this.scanSelectChunk(sql, where, params, guidedExpr, offset);
      if (rows.length === 0) break;
      this.appendEligibleRows(rows, options, excludedPins, excludedQuestionIds, selected);
      offset += rows.length;
      if (rows.length < SELECT_SCAN_CHUNK) break;
    }
    return selected;
  }

  select(rawOptions: SelectExerciseOptions, excludedIds?: ReadonlySet<string>): ExerciseSummary[] {
    const options = parseSelectOptions(rawOptions);
    if (options.count === 0) return [];
    return this.database.read((sql) => {
      const { where, params } = this.selectWhere(options);
      const guidedExpr =
        options.guided === true
          ? `CASE
               WHEN r.worked IS NOT NULL AND r.scaffold IS NOT NULL THEN 0
               WHEN r.worked IS NOT NULL OR r.scaffold IS NOT NULL THEN 1
               ELSE 2
             END`
          : '0';
      return this.collectSelectedRows(sql, options, where, params, guidedExpr, excludedIds).map(
        (row) => summaryFromRow(row, 'approved', row.exposed === 1),
      );
    });
  }

  get(pin: ExercisePin, sessionId?: string, allowDisputed = false): ExercisePreview | undefined {
    const parsedPin = parsePin(pin);
    const session = normalizeOptionalIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    return this.database.read((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined) return undefined;
      const question = this.questionById(sql, parsedPin.questionId);
      if (question === undefined || question.source_withdrawn === 1) return undefined;
      if (row.status === 'retired') return undefined;
      if (row.private_session_id !== null) {
        if (session === undefined || session !== row.private_session_id) return undefined;
      }
      const disputed = allowDisputed && row.status === 'disputed';
      if (disputed) {
        const conceptVersion = this.learning.studyConceptVersion(row.concept_id);
        if (
          conceptVersion === undefined ||
          this.learning.conceptView(row.concept_id) === null ||
          conceptVersion !== row.concept_version
        ) {
          return undefined;
        }
        return previewFromRow(row, 'disputed', row.exposed === 1);
      }
      if (row.private_session_id !== null) {
        if (row.status !== 'private') return undefined;
      } else if (row.status !== 'approved') {
        return undefined;
      }
      const status = this.effectiveStatus(row, question.source_withdrawn);
      if (status !== row.status) return undefined;
      return previewFromRow(row, status, row.exposed === 1);
    });
  }

  canStart(pin: ExercisePin, sessionId: string): boolean {
    let parsedPin: ExercisePin;
    let session: string;
    try {
      parsedPin = parsePin(pin);
      session = normalizeIdentifier(sessionId, 'sessionId', MAX_SESSION_ID_LENGTH);
    } catch {
      return false;
    }
    return this.database.read((sql) => {
      const latest = this.latestRevisionFor(sql, parsedPin.questionId);
      if (latest === undefined || latest.revision !== parsedPin.questionRevision) return false;
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined) return false;
      const question = this.questionById(sql, parsedPin.questionId);
      if (question === undefined || question.source_withdrawn === 1) return false;
      if (row.private_session_id !== null) {
        if (row.status !== 'private' || row.private_session_id !== session) return false;
      } else if (row.status !== 'approved') {
        return false;
      }
      const status = this.effectiveStatus(row, question.source_withdrawn);
      if (status !== row.status) return false;
      return this.learning.studyEligible(row.concept_id);
    });
  }

  exposeIn(sql: WriteSql, pins: ExercisePin[]): void {
    const parsed = parsePins(pins, MAX_EXPOSE_PINS);
    const now = this.nowMs();
    for (const pin of parsed) {
      sql.run(
        `UPDATE exercise_revisions SET exposed = 1, updated_at = ?
         WHERE question_id = ? AND revision = ?`,
        now,
        pin.questionId,
        pin.questionRevision,
      );
    }
  }

  expose(pins: ExercisePin[]): void {
    this.database.write((sql) => {
      this.exposeIn(sql, pins);
    });
  }

  /** Marks released solutions after practice feedback or test summary; separate from inspection. */
  exposeSolutionIn(sql: WriteSql, pins: ExercisePin[]): void {
    const parsed = parsePins(pins, MAX_EXPOSE_PINS);
    const now = this.nowMs();
    for (const pin of parsed) {
      sql.run(
        `UPDATE exercise_revisions SET solution_exposed = 1, updated_at = ?
         WHERE question_id = ? AND revision = ?`,
        now,
        pin.questionId,
        pin.questionRevision,
      );
    }
  }

  exposeSolution(pins: ExercisePin[]): void {
    this.database.write((sql) => {
      this.exposeSolutionIn(sql, pins);
    });
  }

  hasSeenSolution(pin: ExercisePin): boolean {
    let parsedPin: ExercisePin;
    try {
      parsedPin = parsePin(pin);
    } catch {
      return false;
    }
    return this.database.read((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      return row !== undefined && (row.inspected === 1 || row.solution_exposed === 1);
    });
  }

  isWithdrawn(pin: ExercisePin): boolean {
    let parsedPin: ExercisePin;
    try {
      parsedPin = parsePin(pin);
    } catch {
      return false;
    }
    return this.database.read((sql) => {
      const row = this.revisionByPin(sql, parsedPin);
      if (row === undefined || row.origin !== 'sourced') return false;
      const question = this.questionById(sql, parsedPin.questionId);
      return question?.source_withdrawn === 1;
    });
  }
}
