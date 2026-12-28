// Durable learning journal envelope types, receipt validation and legacy-event flattening.
// The v2 envelope wraps the unchanged v1 event schema (`{ type, payload }`) together with one
// atomic receipt outcome; v1 lines remain readable verbatim as a legacy prefix.

import {
  LEARNING_SCHEMA_VERSION,
  type LearningJournalEvent,
  type LearningJournalRecord,
} from '@ophinion/protocol/learning/descriptor';
import {
  LearningJournalEventSchema,
  LearningJournalRecordSchema,
} from '@ophinion/protocol/learning/schemas';
import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import { SyncErrorEnvelopeSchema } from '@ophinion/protocol/sync/schemas';
import type { SerializedLearningState } from './model.js';
import type { StudyStepReceipt } from './study.js';

export const LEARNING_JOURNAL_SCHEMA_VERSION = 2 as const;
export const LEARNING_SNAPSHOT_SCHEMA_VERSION = 2 as const;

export const LEARNING_IDENTITY_ID_MAX_LENGTH = 128;
export const LEARNING_IDENTITY_BINDING_MAX_LENGTH = 256;
export const LEARNING_RECEIPT_MAX_EVENTS = 1024;
export const LEARNING_RECEIPT_REASON_MAX_LENGTH = 256;
export const LEARNING_RECEIPT_CACHE_DEFAULT_SIZE = 512;

export interface LearningTransactionIdentity {
  clientId: string;
  transactionId: number;
  /** Canonical request binding digest supplied by the sync coordinator; compared verbatim. */
  binding: string;
  /** Diagnostic per-delivery id; never part of identity matching. */
  requestId?: string;
}

export interface LearningTransactionLookup {
  clientId: string;
  transactionId: number;
  /** When supplied, a different stored binding resolves to `conflict`. */
  binding?: string;
}

export interface LearningAcceptedRecord {
  schemaVersion: typeof LEARNING_JOURNAL_SCHEMA_VERSION;
  seq: number;
  recordedAt: string;
  outcome: 'accepted';
  events: LearningJournalEvent[];
  syncId: number;
  maxSyncId: number;
  /** Null for local core writes that have no client transaction identity. */
  receipt: LearningTransactionIdentity | null;
}

export interface LearningRefusedRecord {
  schemaVersion: typeof LEARNING_JOURNAL_SCHEMA_VERSION;
  seq: number;
  recordedAt: string;
  outcome: 'refused';
  events: [];
  syncId: null;
  maxSyncId: number;
  receipt: LearningTransactionIdentity;
  error: SyncErrorEnvelope;
}

export interface LearningSessionRetiredRecord {
  schemaVersion: typeof LEARNING_JOURNAL_SCHEMA_VERSION;
  seq: number;
  recordedAt: string;
  outcome: 'session_retired';
  events: [];
  syncId: null;
  maxSyncId: number;
  clientId: string;
  reason: string | null;
}

/** In-memory view of a v1 line; the file keeps the original v1 event record untouched. */
export interface LearningLegacyRecord {
  schemaVersion: typeof LEARNING_SCHEMA_VERSION;
  seq: number;
  recordedAt: string;
  outcome: 'legacy';
  events: [LearningJournalEvent];
  syncId: null;
  maxSyncId: 0;
  receipt: null;
}

export type LearningJournalEntry =
  | LearningAcceptedRecord
  | LearningRefusedRecord
  | LearningSessionRetiredRecord
  | LearningLegacyRecord;

export type LearningJournalMutationRecord = LearningAcceptedRecord | LearningRefusedRecord;

export type LearningCommitOutcome =
  | { status: 'committed'; record: LearningJournalMutationRecord }
  | { status: 'replayed'; record: LearningJournalMutationRecord }
  | { status: 'conflict'; record: LearningJournalMutationRecord }
  | { status: 'retired'; clientId: string };

export type LearningReceiptLookup =
  | { status: 'accepted'; record: LearningAcceptedRecord }
  | { status: 'refused'; record: LearningRefusedRecord }
  | { status: 'conflict'; record: LearningJournalMutationRecord }
  | { status: 'retired'; clientId: string }
  | { status: 'missing' };

export interface LearningSnapshot {
  schemaVersion: typeof LEARNING_SNAPSHOT_SCHEMA_VERSION;
  journalSeq: number;
  maxSyncId: number;
  state: SerializedLearningState;
  /** Accepted study-step confirmation receipts resolved through this snapshot boundary. */
  stepReceipts?: StudyStepReceipt[];
}

export interface LearningPreUpgradeBackup {
  directory: string;
  journalPath: string;
  snapshotPath: string | null;
  manifestPath: string;
  createdAt: string;
  journalSeq: number;
}

export interface LearningJournalLoadResult {
  entries: LearningJournalEntry[];
  /** Flattened legacy-shaped event records for replay; grouped events share the envelope seq. */
  events: LearningJournalRecord[];
  snapshot: LearningSnapshot | null;
  lastSeq: number;
  maxSyncId: number;
  /** True when legacy v1 events exist; the fence persists across restarts via the v1 prefix. */
  requiresVersionedSession: boolean;
  migratedFromV1: boolean;
  needsSeparator: boolean;
  warnings: string[];
  preUpgradeBackup: LearningPreUpgradeBackup | null;
}

export type JournalLineParseResult =
  | { ok: true; entry: LearningJournalEntry }
  | { ok: false; kind: 'malformed'; message: string }
  | { ok: false; kind: 'unsupported'; message: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseBoundedIdentifier(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > maxLength) return null;
  if (value.trim().length === 0 || hasControlCharacter(value)) return null;
  return value;
}

function parseBinding(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > LEARNING_IDENTITY_BINDING_MAX_LENGTH) return null;
  if (value.trim().length === 0 || hasControlCharacter(value)) return null;
  return value;
}

function parseTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > 64) return null;
  if (value.trim().length === 0 || !Number.isFinite(Date.parse(value))) return null;
  return value;
}

function parsePositiveSafeInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (!Number.isSafeInteger(value) || value < 1) return null;
  return value;
}

function parseNonNegativeSafeInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

export function parseLearningClientId(value: unknown): string | null {
  return parseBoundedIdentifier(value, LEARNING_IDENTITY_ID_MAX_LENGTH);
}

export function parseTransactionIdentity(value: unknown): LearningTransactionIdentity | null {
  if (!isPlainRecord(value)) return null;
  const clientId = parseBoundedIdentifier(value.clientId, LEARNING_IDENTITY_ID_MAX_LENGTH);
  const transactionId = parseNonNegativeSafeInteger(value.transactionId);
  const binding = parseBinding(value.binding);
  if (clientId === null || transactionId === null || binding === null) return null;
  if (value.requestId !== undefined) {
    const requestId = parseBoundedIdentifier(value.requestId, LEARNING_IDENTITY_ID_MAX_LENGTH);
    if (requestId === null) return null;
    return { clientId, transactionId, binding, requestId };
  }
  return { clientId, transactionId, binding };
}

function parseEventList(value: unknown, allowEmpty: boolean): LearningJournalEvent[] | null {
  if (!Array.isArray(value)) return null;
  if (!allowEmpty && value.length === 0) return null;
  if (value.length > LEARNING_RECEIPT_MAX_EVENTS) return null;
  const events: LearningJournalEvent[] = [];
  for (const raw of value) {
    const parsed = LearningJournalEventSchema.safeParse(raw);
    if (!parsed.success) return null;
    events.push(parsed.data as LearningJournalEvent);
  }
  return events;
}

function parseRefusalError(value: unknown): SyncErrorEnvelope | null {
  const parsed = SyncErrorEnvelopeSchema.safeParse(value);
  if (!parsed.success) return null;
  return parsed.data;
}

function malformed(message: string): JournalLineParseResult {
  return { ok: false, kind: 'malformed', message };
}

function unsupported(message: string): JournalLineParseResult {
  return { ok: false, kind: 'unsupported', message };
}

function parseLegacyLine(raw: Record<string, unknown>): JournalLineParseResult {
  const parsed = LearningJournalRecordSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.') ?? '';
    const suffix = field.length > 0 ? ` at ${field}` : '';
    return malformed(`has a malformed record${suffix}`);
  }
  const record = parsed.data as LearningJournalRecord;
  return {
    ok: true,
    entry: {
      schemaVersion: LEARNING_SCHEMA_VERSION,
      seq: record.seq,
      recordedAt: record.recordedAt,
      outcome: 'legacy',
      events: [{ type: record.type, payload: record.payload } as LearningJournalEvent],
      syncId: null,
      maxSyncId: 0,
      receipt: null,
    },
  };
}

function parseAcceptedEnvelope(raw: Record<string, unknown>): JournalLineParseResult {
  const base = parseEnvelopeBase(raw);
  if (!base.ok) return base;
  const { seq, recordedAt, maxSyncId } = base;
  const events = parseEventList(raw.events, false);
  if (events === null) return malformed('has a malformed events list');
  const syncId = parsePositiveSafeInteger(raw.syncId);
  if (syncId === null) return malformed('has an invalid sync position');
  if (maxSyncId !== syncId) return malformed('has a mismatched max sync position');
  let receipt: LearningTransactionIdentity | null;
  if (raw.receipt === null) {
    receipt = null;
  } else {
    receipt = parseTransactionIdentity(raw.receipt);
    if (receipt === null) return malformed('has a malformed receipt identity');
  }
  return {
    ok: true,
    entry: {
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq,
      recordedAt,
      outcome: 'accepted',
      events,
      syncId,
      maxSyncId,
      receipt,
    },
  };
}

function parseRefusedEnvelope(raw: Record<string, unknown>): JournalLineParseResult {
  const base = parseEnvelopeBase(raw);
  if (!base.ok) return base;
  const { seq, recordedAt, maxSyncId } = base;
  if (!Array.isArray(raw.events) || raw.events.length !== 0) {
    return malformed('has unexpected events on a refused record');
  }
  if (raw.syncId !== null) return malformed('has a sync position on a refused record');
  const receipt = parseTransactionIdentity(raw.receipt);
  if (receipt === null) return malformed('has a malformed refusal receipt identity');
  const error = parseRefusalError(raw.error);
  if (error === null) return malformed('has a malformed refusal error');
  return {
    ok: true,
    entry: {
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq,
      recordedAt,
      outcome: 'refused',
      events: [],
      syncId: null,
      maxSyncId,
      receipt,
      error,
    },
  };
}

function parseSessionRetiredEnvelope(raw: Record<string, unknown>): JournalLineParseResult {
  const base = parseEnvelopeBase(raw);
  if (!base.ok) return base;
  const { seq, recordedAt, maxSyncId } = base;
  if (!Array.isArray(raw.events) || raw.events.length !== 0) {
    return malformed('has unexpected events on a retired session record');
  }
  if (raw.syncId !== null) return malformed('has a sync position on a retired session record');
  const clientId = parseBoundedIdentifier(raw.clientId, LEARNING_IDENTITY_ID_MAX_LENGTH);
  if (clientId === null) return malformed('has a malformed retired session identity');
  let reason: string | null = null;
  if (raw.reason !== undefined && raw.reason !== null) {
    if (typeof raw.reason !== 'string' || raw.reason.length > LEARNING_RECEIPT_REASON_MAX_LENGTH) {
      return malformed('has a malformed retired session reason');
    }
    reason = raw.reason;
  }
  return {
    ok: true,
    entry: {
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq,
      recordedAt,
      outcome: 'session_retired',
      events: [],
      syncId: null,
      maxSyncId,
      clientId,
      reason,
    },
  };
}

type EnvelopeBaseParse =
  | { ok: true; seq: number; recordedAt: string; maxSyncId: number }
  | { ok: false; kind: 'malformed'; message: string };

function parseEnvelopeBase(raw: Record<string, unknown>): EnvelopeBaseParse {
  const seq = parsePositiveSafeInteger(raw.seq);
  if (seq === null) return { ok: false, kind: 'malformed', message: 'has an invalid sequence' };
  const recordedAt = parseTimestamp(raw.recordedAt);
  if (recordedAt === null) {
    return { ok: false, kind: 'malformed', message: 'has an invalid recorded timestamp' };
  }
  const maxSyncId = parseNonNegativeSafeInteger(raw.maxSyncId);
  if (maxSyncId === null) {
    return { ok: false, kind: 'malformed', message: 'has an invalid max sync position' };
  }
  return { ok: true, seq, recordedAt, maxSyncId };
}

function parseV2Envelope(raw: Record<string, unknown>): JournalLineParseResult {
  switch (raw.outcome) {
    case 'accepted':
      return parseAcceptedEnvelope(raw);
    case 'refused':
      return parseRefusedEnvelope(raw);
    case 'session_retired':
      return parseSessionRetiredEnvelope(raw);
    default:
      return malformed('has an unknown durable record outcome');
  }
}

/** Parses one stored journal line into a normalized entry without exposing payload text. */
export function parseLearningJournalLine(rawLine: string): JournalLineParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(rawLine);
  } catch {
    return malformed('is not valid JSON');
  }
  if (!isPlainRecord(raw)) return malformed('is not a record object');
  const version = raw.schemaVersion;
  if (version === undefined || version === LEARNING_SCHEMA_VERSION) {
    return parseLegacyLine(raw);
  }
  if (version === LEARNING_JOURNAL_SCHEMA_VERSION) return parseV2Envelope(raw);
  if (
    typeof version === 'number' &&
    Number.isInteger(version) &&
    version > LEARNING_JOURNAL_SCHEMA_VERSION
  ) {
    return unsupported(
      `uses newer schema version ${version} (supported: ${LEARNING_JOURNAL_SCHEMA_VERSION})`,
    );
  }
  return unsupported(
    `uses an unsupported schema version (supported: ${LEARNING_JOURNAL_SCHEMA_VERSION})`,
  );
}

export interface LearningJournalLineSlice {
  line: string;
  lineNumber: number;
  /** Byte offset where this line starts in the UTF-8 journal file. */
  offset: number;
  /** Byte length of `line` excluding the terminating LF (a CR, if present, is included). */
  length: number;
  terminated: boolean;
}

/** Splits journal content into lines with exact UTF-8 byte offsets (supports CRLF and Unicode). */
export function splitLearningJournalContent(content: string): LearningJournalLineSlice[] {
  const slices: LearningJournalLineSlice[] = [];
  let index = 0;
  let lineNumber = 0;
  let offset = 0;
  while (index < content.length) {
    const newlineIndex = content.indexOf('\n', index);
    lineNumber += 1;
    if (newlineIndex === -1) {
      const line = content.slice(index);
      const length = Buffer.byteLength(line, 'utf8');
      slices.push({ line, lineNumber, offset, length, terminated: false });
      break;
    }
    const line = content.slice(index, newlineIndex);
    const length = Buffer.byteLength(line, 'utf8');
    slices.push({ line, lineNumber, offset, length, terminated: true });
    offset += length + 1;
    index = newlineIndex + 1;
  }
  return slices;
}

export function flattenJournalEntry(entry: LearningJournalEntry): LearningJournalRecord[] {
  return entry.events.map(
    (event) =>
      ({
        schemaVersion: LEARNING_SCHEMA_VERSION,
        seq: entry.seq,
        recordedAt: entry.recordedAt,
        ...event,
      }) as LearningJournalRecord,
  );
}

export function identityKey(clientId: string, transactionId: number): string {
  return JSON.stringify([clientId, transactionId]);
}

export function lookupMutationRecord(
  record: LearningJournalMutationRecord,
  lookup: LearningTransactionLookup,
): LearningReceiptLookup | null {
  const receipt = record.receipt;
  if (receipt === null) return null;
  if (receipt.clientId !== lookup.clientId || receipt.transactionId !== lookup.transactionId) {
    return null;
  }
  if (lookup.binding !== undefined && receipt.binding !== lookup.binding) {
    return { status: 'conflict', record };
  }
  return record.outcome === 'accepted'
    ? { status: 'accepted', record }
    : { status: 'refused', record };
}
