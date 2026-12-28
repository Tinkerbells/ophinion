// Append-only learning journal and atomic derived-state snapshot store under `<dataDir>/learning/`.
// v1 event lines are preserved verbatim as a prefix; v2 envelopes add atomic durable receipts,
// persisted sync positions and explicit session retirement fences.

import { randomUUID } from 'node:crypto';
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  ATTEMPT_RECORDED_EVENT_TYPE,
  LEARNING_SCHEMA_VERSION,
  type LearningJournalEvent,
} from '@ophinion/protocol/learning/descriptor';
import { LearningJournalEventSchema } from '@ophinion/protocol/learning/schemas';
import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import { SyncErrorEnvelopeSchema } from '@ophinion/protocol/sync/schemas';
import { parseSerializedLearningState, type SerializedLearningState } from './model.js';
import {
  LEARNING_JOURNAL_SCHEMA_VERSION,
  LEARNING_RECEIPT_CACHE_DEFAULT_SIZE,
  LEARNING_RECEIPT_MAX_EVENTS,
  LEARNING_RECEIPT_REASON_MAX_LENGTH,
  LEARNING_SNAPSHOT_SCHEMA_VERSION,
  flattenJournalEntry,
  identityKey,
  parseLearningClientId,
  parseLearningJournalLine,
  parseTransactionIdentity,
  splitLearningJournalContent,
  type LearningAcceptedRecord,
  type LearningCommitOutcome,
  type LearningJournalEntry,
  type LearningJournalLoadResult,
  type LearningPreUpgradeBackup,
  type LearningReceiptLookup,
  type LearningRefusedRecord,
  type LearningSessionRetiredRecord,
  type LearningSnapshot,
  type LearningTransactionIdentity,
  type LearningTransactionLookup,
} from './receipt.js';
import {
  LearningReceiptStore,
  createLearningReceiptIndex,
  type LearningReceiptIndexSnapshot,
  type LearningReceiptLocation,
} from './receipt-store.js';
import { parseStudyStepReceipts, type StudyStepReceipt } from './study.js';

export {
  LEARNING_JOURNAL_SCHEMA_VERSION,
  LEARNING_SNAPSHOT_SCHEMA_VERSION,
  flattenJournalEntry,
  parseLearningJournalLine,
  type LearningAcceptedRecord,
  type LearningCommitOutcome,
  type LearningJournalEntry,
  type LearningJournalLoadResult,
  type LearningJournalMutationRecord,
  type LearningLegacyRecord,
  type LearningPreUpgradeBackup,
  type LearningReceiptLookup,
  type LearningRefusedRecord,
  type LearningSessionRetiredRecord,
  type LearningSnapshot,
  type LearningTransactionIdentity,
  type LearningTransactionLookup,
} from './receipt.js';

export type LearningJournalErrorCode =
  | 'io'
  | 'malformed'
  | 'sequence'
  | 'schema'
  | 'closed'
  | 'invalid_event'
  | 'invalid_snapshot'
  | 'invalid_receipt';

export class LearningJournalError extends Error {
  readonly code: LearningJournalErrorCode;

  constructor(code: LearningJournalErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LearningJournalError';
    this.code = code;
  }
}

export class LearningSchemaError extends LearningJournalError {
  constructor(message: string, options?: ErrorOptions) {
    super('schema', message, options);
    this.name = 'LearningSchemaError';
  }
}

export interface LearningJournalPaths {
  directory: string;
  journalPath: string;
  snapshotPath: string;
  preUpgradeBackupDir: string;
}

export interface LearningJournalOptions {
  dataDir: string;
  /** Milliseconds clock used for `recordedAt`. Defaults to `Date.now`. */
  now?: () => number;
  onError?: (error: unknown, context: string) => void;
  /** Maximum hot receipt entries retained in memory. Defaults to 512. */
  receiptCacheSize?: number;
}

export interface CommitMutationInput {
  receipt: LearningTransactionIdentity | null;
  events: readonly LearningJournalEvent[];
  syncId: number;
}

export interface CommitRefusalInput {
  receipt: LearningTransactionIdentity;
  error: SyncErrorEnvelope;
}

export interface CommitSessionRetiredInput {
  clientId: string;
  reason?: string;
}

interface JournalFileRead {
  entries: LearningJournalEntry[];
  lastSeq: number;
  maxSyncId: number;
  hasLegacy: boolean;
  hasV2: boolean;
  needsSeparator: boolean;
  repairOffset: number | null;
  content: string;
  committedContent: string;
  receiptIndex: LearningReceiptIndexSnapshot;
  committedBytes: number;
}

interface JournalOrderState {
  maxSyncId: number;
  seenV2: boolean;
  identities: Set<string>;
  stepIds: Set<string>;
}

interface ReadFromDiskOptions {
  prepareBackup: boolean;
  requireClean: boolean;
}

const PRE_UPGRADE_JOURNAL = 'journal.jsonl';
const PRE_UPGRADE_SNAPSHOT = 'snapshot.json';
const PRE_UPGRADE_MANIFEST = 'manifest.json';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === 'string' ? code : undefined;
}

function isNotFoundError(error: unknown): boolean {
  return errorCodeOf(error) === 'ENOENT';
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

async function syncDirectory(path: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, 'r');
    await handle.sync();
  } catch (error) {
    const code = errorCodeOf(error);
    if (
      code !== 'EINVAL' &&
      code !== 'ENOTSUP' &&
      code !== 'EISDIR' &&
      code !== 'EPERM' &&
      code !== 'EACCES' &&
      code !== 'EROFS'
    ) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}

async function writeDurableFile(
  path: string,
  content: string,
  flag: 'wx' | 'w' = 'wx',
): Promise<void> {
  const handle = await open(path, flag, 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function normalizeSnapshotReceipts(
  stepReceipts: readonly StudyStepReceipt[] | undefined,
  boundaryMaxSyncId: number,
): StudyStepReceipt[] | undefined {
  if (stepReceipts === undefined) return undefined;
  const parsedReceipts = parseStudyStepReceipts(stepReceipts);
  if (parsedReceipts === null) {
    throw new LearningJournalError(
      'invalid_snapshot',
      'Learning snapshot study step receipts are malformed',
    );
  }
  for (const receipt of parsedReceipts) {
    if (receipt.syncId > boundaryMaxSyncId) {
      throw new LearningJournalError(
        'invalid_snapshot',
        `Learning snapshot step receipt sync position ${receipt.syncId} is outside the committed journal prefix`,
      );
    }
  }
  return parsedReceipts.length > 0 ? parsedReceipts : undefined;
}

export function learningJournalPaths(dataDir: string): LearningJournalPaths {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new RangeError('LearningJournal requires a dataDir');
  }
  const directory = join(resolve(dataDir), 'learning');
  return {
    directory,
    journalPath: join(directory, 'journal.jsonl'),
    snapshotPath: join(directory, 'snapshot.json'),
    preUpgradeBackupDir: join(directory, 'pre-upgrade', 'v1'),
  };
}

async function readPreUpgradeBackupInfo(
  directory: string,
): Promise<LearningPreUpgradeBackup | null> {
  const manifestPath = join(directory, PRE_UPGRADE_MANIFEST);
  let content: string;
  try {
    content = await readFile(manifestPath, 'utf8');
  } catch {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isPlainRecord(raw)) return null;
  if (raw.schemaVersion !== LEARNING_SCHEMA_VERSION) return null;
  if (typeof raw.createdAt !== 'string' || raw.createdAt.length === 0) return null;
  if (
    typeof raw.journalSeq !== 'number' ||
    !Number.isSafeInteger(raw.journalSeq) ||
    raw.journalSeq < 0
  ) {
    return null;
  }
  if (typeof raw.snapshotPresent !== 'boolean') return null;
  return {
    directory,
    journalPath: join(directory, PRE_UPGRADE_JOURNAL),
    snapshotPath: raw.snapshotPresent ? join(directory, PRE_UPGRADE_SNAPSHOT) : null,
    manifestPath,
    createdAt: raw.createdAt,
    journalSeq: raw.journalSeq,
  };
}

/** True when the previous binary can read this snapshot (v1 or a malformed blob it ignores). */
function isLegacyCompatibleSnapshot(content: string): boolean {
  try {
    const raw: unknown = JSON.parse(content);
    if (!isPlainRecord(raw)) return true;
    const version = raw.schemaVersion;
    return !(
      typeof version === 'number' &&
      Number.isInteger(version) &&
      version > LEARNING_SCHEMA_VERSION
    );
  } catch {
    return true;
  }
}

async function preUpgradeBackupMatches(
  existing: LearningPreUpgradeBackup,
  committedJournalContent: string,
): Promise<boolean> {
  try {
    if ((await readFile(existing.journalPath, 'utf8')) !== committedJournalContent) return false;
    if (existing.snapshotPath === null) return true;
    return isLegacyCompatibleSnapshot(await readFile(existing.snapshotPath, 'utf8'));
  } catch {
    return false;
  }
}

async function readPreUpgradeSnapshot(path: string): Promise<string | null> {
  let content: string;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw new LearningJournalError('io', `Failed to read learning snapshot at ${path}`, {
      cause: error,
    });
  }
  return isLegacyCompatibleSnapshot(content) ? content : null;
}

async function createPreUpgradeBackup(options: {
  backupDir: string;
  journalContent: string;
  snapshotContent: string | null;
  journalSeq: number;
  recordedAt: string;
  report: (error: unknown, context: string) => void;
}): Promise<LearningPreUpgradeBackup> {
  const parent = dirname(options.backupDir);
  const tempDir = `${options.backupDir}.tmp-${randomUUID()}`;
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await mkdir(tempDir, { recursive: true, mode: 0o700 });
    await writeDurableFile(join(tempDir, PRE_UPGRADE_JOURNAL), options.journalContent, 'wx');
    if (options.snapshotContent !== null) {
      await writeDurableFile(join(tempDir, PRE_UPGRADE_SNAPSHOT), options.snapshotContent, 'wx');
    }
    const snapshotPresent = options.snapshotContent !== null;
    const manifest = {
      schemaVersion: LEARNING_SCHEMA_VERSION,
      createdAt: options.recordedAt,
      journalSeq: options.journalSeq,
      snapshotPresent,
      journalPath: PRE_UPGRADE_JOURNAL,
      snapshotPath: snapshotPresent ? PRE_UPGRADE_SNAPSHOT : null,
    };
    await writeDurableFile(join(tempDir, PRE_UPGRADE_MANIFEST), JSON.stringify(manifest), 'wx');
    await syncDirectory(tempDir);
    if (await pathExists(options.backupDir)) {
      await rm(options.backupDir, { recursive: true, force: true });
      await syncDirectory(parent);
    }
    await rename(tempDir, options.backupDir);
    await syncDirectory(parent);
  } catch (error) {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch (cleanupError) {
      options.report(cleanupError, 'backup:cleanup');
    }
    if (error instanceof LearningJournalError) throw error;
    throw new LearningJournalError(
      'io',
      `Failed to create pre-upgrade backup at ${options.backupDir}`,
      { cause: error },
    );
  }
  const info = await readPreUpgradeBackupInfo(options.backupDir);
  if (info === null) {
    throw new LearningJournalError(
      'io',
      `Pre-upgrade backup at ${options.backupDir} has an invalid manifest`,
    );
  }
  return info;
}

function parseScanLine(
  journalPath: string,
  line: string,
  lineNumber: number,
  complete: boolean,
): LearningJournalEntry | null {
  const result = parseLearningJournalLine(line);
  if (result.ok) return result.entry;
  if (result.kind === 'unsupported') {
    throw new LearningSchemaError(
      `Learning journal at ${journalPath} line ${lineNumber} ${result.message}`,
    );
  }
  if (!complete) return null;
  throw new LearningJournalError(
    'malformed',
    `Learning journal at ${journalPath} line ${lineNumber} ${result.message}`,
  );
}

export class LearningJournal {
  readonly journalPath: string;
  readonly snapshotPath: string;
  readonly preUpgradeBackupDir: string;
  private readonly directory: string;
  private readonly now: () => number;
  private readonly onError: (error: unknown, context: string) => void;
  private readonly receipts: LearningReceiptStore;
  private queue: Promise<void> = Promise.resolve();
  private lastSeqValue = 0;
  private maxSyncIdValue = 0;
  private requiresVersionedSessionValue = false;
  private needsSeparatorValue = false;
  private repairOffsetValue: number | null = null;
  private committedBytesValue = 0;
  private loadedValue = false;
  private directorySyncedValue = false;
  private closed = false;

  constructor(options: LearningJournalOptions) {
    const paths = learningJournalPaths(options.dataDir);
    this.directory = paths.directory;
    this.journalPath = paths.journalPath;
    this.snapshotPath = paths.snapshotPath;
    this.preUpgradeBackupDir = paths.preUpgradeBackupDir;
    this.now = options.now ?? Date.now;
    this.onError =
      options.onError ??
      ((error, context) => console.error(`[ophinion/daemon] learning journal ${context}`, error));
    const cacheSize = options.receiptCacheSize ?? LEARNING_RECEIPT_CACHE_DEFAULT_SIZE;
    this.receipts = new LearningReceiptStore({
      journalPath: this.journalPath,
      maxCacheEntries: cacheSize,
      parseLine: (line, lineNumber, complete) =>
        parseScanLine(this.journalPath, line, lineNumber, complete),
    });
  }

  get lastSeq(): number {
    return this.lastSeqValue;
  }

  get maxSyncId(): number {
    return this.maxSyncIdValue;
  }

  get requiresVersionedSession(): boolean {
    return this.requiresVersionedSessionValue;
  }

  get needsSeparator(): boolean {
    return this.needsSeparatorValue;
  }

  get loaded(): boolean {
    return this.loadedValue;
  }

  private report(error: unknown, context: string): void {
    try {
      this.onError(error, context);
    } catch (reporterError) {
      console.error('[ophinion/daemon] learning journal error reporter failed', reporterError);
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private closedError(): LearningJournalError {
    return new LearningJournalError('closed', 'Learning journal is closed');
  }

  private unsupportedLineError(message: string, lineNumber: number): LearningSchemaError {
    return new LearningSchemaError(
      `Learning journal at ${this.journalPath} line ${lineNumber} ${message}`,
    );
  }

  private malformedLineError(message: string, lineNumber: number): LearningJournalError {
    return new LearningJournalError(
      'malformed',
      `Learning journal at ${this.journalPath} line ${lineNumber} ${message}`,
    );
  }

  private sequenceMismatchError(
    lineNumber: number,
    found: number,
    expected: number,
  ): LearningJournalError {
    const detail =
      found > expected
        ? `sequence gap (expected ${expected}, found ${found})`
        : `out-of-order sequence (expected ${expected}, found ${found})`;
    return new LearningJournalError(
      'sequence',
      `Learning journal at ${this.journalPath} line ${lineNumber} has a ${detail}`,
    );
  }

  private parseCompleteLine(
    line: string,
    lineNumber: number,
    expectedSeq: number,
    order: JournalOrderState,
  ): LearningJournalEntry {
    const result = parseLearningJournalLine(line);
    if (!result.ok) {
      if (result.kind === 'unsupported') {
        throw this.unsupportedLineError(result.message, lineNumber);
      }
      throw this.malformedLineError(result.message, lineNumber);
    }
    this.validateEntryOrder(result.entry, lineNumber, expectedSeq, order);
    return result.entry;
  }

  private parseTrailingFragment(
    fragment: string,
    lineNumber: number,
    expectedSeq: number,
    order: JournalOrderState,
  ): LearningJournalEntry | null {
    const result = parseLearningJournalLine(fragment);
    if (!result.ok) {
      if (result.kind === 'unsupported') {
        throw this.unsupportedLineError(result.message, lineNumber);
      }
      return null;
    }
    this.validateEntryOrder(result.entry, lineNumber, expectedSeq, order);
    return result.entry;
  }

  private validateEntryOrder(
    entry: LearningJournalEntry,
    lineNumber: number,
    expectedSeq: number,
    order: JournalOrderState,
  ): void {
    if (entry.seq !== expectedSeq) {
      throw this.sequenceMismatchError(lineNumber, entry.seq, expectedSeq);
    }
    if (entry.schemaVersion === LEARNING_SCHEMA_VERSION) {
      if (order.seenV2) {
        throw new LearningSchemaError(
          `Learning journal at ${this.journalPath} line ${lineNumber} has a legacy v1 record after a v2 record`,
        );
      }
      return;
    }
    order.seenV2 = true;
    if (entry.outcome === 'accepted') {
      if (entry.syncId <= order.maxSyncId) {
        throw new LearningJournalError(
          'sequence',
          `Learning journal at ${this.journalPath} line ${lineNumber} has sync position ${entry.syncId} that does not advance past ${order.maxSyncId}`,
        );
      }
      order.maxSyncId = entry.maxSyncId;
      this.trackReceiptIdentity(entry, lineNumber, order);
      this.trackStepIdentity(entry, lineNumber, order);
      return;
    }
    if (entry.maxSyncId !== order.maxSyncId) {
      throw new LearningJournalError(
        'sequence',
        `Learning journal at ${this.journalPath} line ${lineNumber} has max sync position ${entry.maxSyncId} after ${order.maxSyncId}`,
      );
    }
    if (entry.outcome === 'refused') this.trackReceiptIdentity(entry, lineNumber, order);
  }

  private trackReceiptIdentity(
    entry: LearningAcceptedRecord | LearningRefusedRecord,
    lineNumber: number,
    order: JournalOrderState,
  ): void {
    const receipt = entry.receipt;
    if (receipt === null) return;
    const key = identityKey(receipt.clientId, receipt.transactionId);
    if (order.identities.has(key)) {
      throw new LearningJournalError(
        'malformed',
        `Learning journal at ${this.journalPath} line ${lineNumber} has a duplicate receipt identity`,
      );
    }
    order.identities.add(key);
  }

  private trackStepIdentity(
    entry: LearningAcceptedRecord,
    lineNumber: number,
    order: JournalOrderState,
  ): void {
    for (const event of entry.events) {
      if (event.type !== ATTEMPT_RECORDED_EVENT_TYPE) continue;
      const stepId = event.payload.stepId;
      if (stepId === undefined) continue;
      if (order.stepIds.has(stepId)) {
        throw new LearningJournalError(
          'malformed',
          `Learning journal at ${this.journalPath} line ${lineNumber} has a duplicate study step receipt`,
        );
      }
      order.stepIds.add(stepId);
    }
  }

  private indexEntry(
    entry: LearningJournalEntry,
    offset: number,
    length: number,
    receiptIndex: LearningReceiptIndexSnapshot,
  ): void {
    const location: LearningReceiptLocation = { offset, length };
    if (entry.schemaVersion === LEARNING_SCHEMA_VERSION) return;
    if (entry.outcome === 'accepted' || entry.outcome === 'refused') {
      if (entry.receipt !== null) {
        receiptIndex.receipts.set(
          identityKey(entry.receipt.clientId, entry.receipt.transactionId),
          location,
        );
      }
      return;
    }
    receiptIndex.retiredClients.add(entry.clientId);
    receiptIndex.retired.set(entry.clientId, location);
  }

  private parseJournalContent(content: string): JournalFileRead {
    const entries: LearningJournalEntry[] = [];
    const order: JournalOrderState = {
      maxSyncId: 0,
      seenV2: false,
      identities: new Set(),
      stepIds: new Set(),
    };
    const receiptIndex = createLearningReceiptIndex();
    let expectedSeq = 1;
    let lastSeq = 0;
    let needsSeparator = false;
    let repairOffset: number | null = null;
    let committedBytes = 0;
    for (const slice of splitLearningJournalContent(content)) {
      if (slice.terminated) {
        const entry = this.parseCompleteLine(slice.line, slice.lineNumber, expectedSeq, order);
        entries.push(entry);
        this.indexEntry(entry, slice.offset, slice.length, receiptIndex);
        expectedSeq = entry.seq + 1;
        lastSeq = entry.seq;
        committedBytes = slice.offset + slice.length + 1;
        continue;
      }
      needsSeparator = true;
      if (slice.line.length === 0) {
        committedBytes = slice.offset;
        continue;
      }
      const entry = this.parseTrailingFragment(slice.line, slice.lineNumber, expectedSeq, order);
      if (entry === null) {
        repairOffset = slice.offset;
        committedBytes = slice.offset;
        continue;
      }
      entries.push(entry);
      this.indexEntry(entry, slice.offset, slice.length, receiptIndex);
      lastSeq = entry.seq;
      committedBytes = slice.offset + slice.length;
    }
    return {
      entries,
      lastSeq,
      maxSyncId: order.maxSyncId,
      hasLegacy: entries.some((entry) => entry.schemaVersion === LEARNING_SCHEMA_VERSION),
      hasV2: order.seenV2,
      needsSeparator,
      repairOffset,
      content,
      committedContent:
        committedBytes >= Buffer.byteLength(content, 'utf8')
          ? content
          : Buffer.from(content, 'utf8').subarray(0, committedBytes).toString('utf8'),
      receiptIndex,
      committedBytes,
    };
  }

  private async readJournalFile(): Promise<JournalFileRead> {
    let content: string;
    try {
      content = await readFile(this.journalPath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) {
        return {
          entries: [],
          lastSeq: 0,
          maxSyncId: 0,
          hasLegacy: false,
          hasV2: false,
          needsSeparator: false,
          repairOffset: null,
          content: '',
          committedContent: '',
          receiptIndex: createLearningReceiptIndex(),
          committedBytes: 0,
        };
      }
      throw new LearningJournalError(
        'io',
        `Failed to read learning journal at ${this.journalPath}`,
        { cause: error },
      );
    }
    return this.parseJournalContent(content);
  }

  private snapshotWarnings(warnings: string[], path: string, message: string): void {
    warnings.push(`Learning snapshot at ${path} ${message}`);
  }

  private parseSnapshotState(
    raw: Record<string, unknown>,
    warnings: string[],
    lastSeq: number,
  ): {
    journalSeq: number;
    state: SerializedLearningState;
    stepReceipts?: StudyStepReceipt[];
  } | null {
    const journalSeq = raw.journalSeq;
    if (typeof journalSeq !== 'number' || !Number.isSafeInteger(journalSeq) || journalSeq < 0) {
      this.snapshotWarnings(
        warnings,
        this.snapshotPath,
        'has an invalid journal sequence and was ignored',
      );
      return null;
    }
    if (journalSeq > lastSeq) {
      this.snapshotWarnings(
        warnings,
        this.snapshotPath,
        'is ahead of the journal tail and was ignored',
      );
      return null;
    }
    const state = parseSerializedLearningState(raw.state);
    if (state === null) {
      this.snapshotWarnings(warnings, this.snapshotPath, 'has a malformed state and was ignored');
      return null;
    }
    let stepReceipts: StudyStepReceipt[] | undefined;
    if (raw.stepReceipts !== undefined) {
      const parsedReceipts = parseStudyStepReceipts(raw.stepReceipts);
      if (parsedReceipts === null) {
        this.snapshotWarnings(
          warnings,
          this.snapshotPath,
          'has malformed study step receipts and was ignored',
        );
        return null;
      }
      if (parsedReceipts.length > 0) stepReceipts = parsedReceipts;
    }
    return {
      journalSeq,
      state,
      ...(stepReceipts !== undefined ? { stepReceipts } : {}),
    };
  }

  private async readSnapshot(
    lastSeq: number,
    journalMaxSyncId: number,
  ): Promise<{ snapshot: LearningSnapshot | null; warnings: string[] }> {
    const warnings: string[] = [];
    let content: string;
    try {
      content = await readFile(this.snapshotPath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) return { snapshot: null, warnings };
      this.snapshotWarnings(warnings, this.snapshotPath, 'could not be read and was ignored');
      this.report(error, 'snapshot:read');
      return { snapshot: null, warnings };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      this.snapshotWarnings(warnings, this.snapshotPath, 'is not valid JSON and was ignored');
      return { snapshot: null, warnings };
    }
    if (!isPlainRecord(raw)) {
      this.snapshotWarnings(warnings, this.snapshotPath, 'is malformed and was ignored');
      return { snapshot: null, warnings };
    }
    const version = raw.schemaVersion;
    if (
      typeof version === 'number' &&
      Number.isInteger(version) &&
      version > LEARNING_SNAPSHOT_SCHEMA_VERSION
    ) {
      throw new LearningSchemaError(
        `Learning snapshot at ${this.snapshotPath} uses newer schema version ${version} (supported: ${LEARNING_SNAPSHOT_SCHEMA_VERSION})`,
      );
    }
    if (version === LEARNING_SCHEMA_VERSION) {
      return this.readLegacySnapshot(raw, lastSeq, warnings);
    }
    if (version !== LEARNING_SNAPSHOT_SCHEMA_VERSION) {
      this.snapshotWarnings(
        warnings,
        this.snapshotPath,
        'uses an unsupported schema version and was ignored',
      );
      return { snapshot: null, warnings };
    }
    return this.readCurrentSnapshot(raw, lastSeq, journalMaxSyncId, warnings);
  }

  private readLegacySnapshot(
    raw: Record<string, unknown>,
    lastSeq: number,
    warnings: string[],
  ): { snapshot: LearningSnapshot | null; warnings: string[] } {
    const parsed = this.parseSnapshotState(raw, warnings, lastSeq);
    if (parsed === null) return { snapshot: null, warnings };
    return {
      snapshot: {
        schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
        journalSeq: parsed.journalSeq,
        maxSyncId: 0,
        state: parsed.state,
        ...(parsed.stepReceipts !== undefined ? { stepReceipts: parsed.stepReceipts } : {}),
      },
      warnings,
    };
  }

  private readCurrentSnapshot(
    raw: Record<string, unknown>,
    lastSeq: number,
    journalMaxSyncId: number,
    warnings: string[],
  ): { snapshot: LearningSnapshot | null; warnings: string[] } {
    const maxSyncId = raw.maxSyncId;
    if (typeof maxSyncId !== 'number' || !Number.isSafeInteger(maxSyncId) || maxSyncId < 0) {
      this.snapshotWarnings(
        warnings,
        this.snapshotPath,
        'has an invalid max sync position and was ignored',
      );
      return { snapshot: null, warnings };
    }
    if (maxSyncId > journalMaxSyncId) {
      this.snapshotWarnings(
        warnings,
        this.snapshotPath,
        'is ahead of the journal sync position and was ignored',
      );
      return { snapshot: null, warnings };
    }
    const parsed = this.parseSnapshotState(raw, warnings, lastSeq);
    if (parsed === null) return { snapshot: null, warnings };
    return {
      snapshot: {
        schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
        journalSeq: parsed.journalSeq,
        maxSyncId,
        state: parsed.state,
        ...(parsed.stepReceipts !== undefined ? { stepReceipts: parsed.stepReceipts } : {}),
      },
      warnings,
    };
  }

  private timestamp(): string {
    const nowMs = this.now();
    if (!Number.isFinite(nowMs)) {
      throw new LearningJournalError(
        'invalid_event',
        'Learning journal clock returned an invalid timestamp',
      );
    }
    return new Date(nowMs).toISOString();
  }

  private async preparePreUpgradeBackup(
    journal: JournalFileRead,
  ): Promise<LearningPreUpgradeBackup | null> {
    const backupExists = await pathExists(this.preUpgradeBackupDir);
    const existing = backupExists ? await readPreUpgradeBackupInfo(this.preUpgradeBackupDir) : null;
    if (backupExists && existing === null) {
      this.report(
        new LearningJournalError(
          'malformed',
          `Pre-upgrade backup at ${this.preUpgradeBackupDir} has an invalid manifest`,
        ),
        'backup:manifest',
      );
    }
    if (!journal.hasLegacy || journal.hasV2) return existing;
    if (existing !== null && (await preUpgradeBackupMatches(existing, journal.committedContent))) {
      return existing;
    }
    let snapshotContent = await readPreUpgradeSnapshot(this.snapshotPath);
    if (snapshotContent === null && existing !== null && existing.snapshotPath !== null) {
      snapshotContent = await readPreUpgradeSnapshot(existing.snapshotPath);
    }
    return createPreUpgradeBackup({
      backupDir: this.preUpgradeBackupDir,
      journalContent: journal.committedContent,
      snapshotContent,
      journalSeq: journal.lastSeq,
      recordedAt: this.timestamp(),
      report: (error, context) => this.report(error, context),
    });
  }

  private async readFromDisk(options: ReadFromDiskOptions): Promise<LearningJournalLoadResult> {
    const journal = await this.readJournalFile();
    if (options.requireClean && journal.needsSeparator) {
      throw new LearningJournalError(
        'malformed',
        `Learning journal at ${this.journalPath} has an unterminated trailing record`,
      );
    }
    const snapshotRead = await this.readSnapshot(journal.lastSeq, journal.maxSyncId);
    for (const warning of snapshotRead.warnings) {
      this.report(new Error(warning), 'snapshot:ignored');
    }
    const preUpgradeBackup = options.prepareBackup
      ? await this.preparePreUpgradeBackup(journal)
      : null;
    this.lastSeqValue = journal.lastSeq;
    this.maxSyncIdValue = journal.maxSyncId;
    this.requiresVersionedSessionValue = journal.hasLegacy;
    this.needsSeparatorValue = journal.needsSeparator;
    this.repairOffsetValue = journal.repairOffset;
    this.committedBytesValue = journal.committedBytes;
    this.receipts.replaceIndex(journal.receiptIndex);
    this.loadedValue = true;
    return {
      entries: journal.entries,
      events: journal.entries.flatMap((entry) => flattenJournalEntry(entry)),
      snapshot: snapshotRead.snapshot,
      lastSeq: journal.lastSeq,
      maxSyncId: journal.maxSyncId,
      requiresVersionedSession: journal.hasLegacy,
      migratedFromV1: journal.hasLegacy,
      needsSeparator: journal.needsSeparator,
      warnings: snapshotRead.warnings,
      preUpgradeBackup,
    };
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loadedValue) return;
    await this.readFromDisk({ prepareBackup: true, requireClean: false });
    this.receipts.clearCache();
  }

  /** Reads the journal and optional snapshot, validating committed data and backing up v1. */
  load(): Promise<LearningJournalLoadResult> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(async () => {
      const result = await this.readFromDisk({ prepareBackup: true, requireClean: false });
      this.receipts.clearCache();
      return result;
    });
  }

  /** Re-reads committed state from disk, discarding the hot receipt cache. */
  reload(): Promise<LearningJournalLoadResult> {
    return this.load();
  }

  /** Read-only validation for backup import; never repairs or writes a pre-upgrade backup. */
  validate(): Promise<LearningJournalLoadResult> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(() => this.readFromDisk({ prepareBackup: false, requireClean: true }));
  }

  private async appendLine(line: string): Promise<LearningReceiptLocation> {
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new LearningJournalError(
        'io',
        `Failed to create learning journal directory at ${this.directory}`,
        { cause: error },
      );
    }
    try {
      const repairOffset = this.repairOffsetValue;
      if (repairOffset !== null) {
        await truncate(this.journalPath, repairOffset);
        this.repairOffsetValue = null;
        this.needsSeparatorValue = false;
        this.committedBytesValue = repairOffset;
      }
      const prefix = this.needsSeparatorValue ? '\n' : '';
      const offset = this.committedBytesValue + (prefix.length > 0 ? 1 : 0);
      const length = Buffer.byteLength(line, 'utf8');
      const data = `${prefix}${line}\n`;
      const handle = await open(this.journalPath, 'a', 0o600);
      try {
        await handle.writeFile(data, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (!this.directorySyncedValue) {
        await syncDirectory(this.directory);
        this.directorySyncedValue = true;
      }
      this.committedBytesValue = offset + length + 1;
      return { offset, length };
    } catch (error) {
      this.loadedValue = false;
      this.receipts.clearCache();
      if (error instanceof LearningJournalError) throw error;
      throw new LearningJournalError(
        'io',
        `Failed to append to learning journal at ${this.journalPath}`,
        { cause: error },
      );
    }
  }

  private async appendEntry(entry: LearningJournalEntry): Promise<LearningReceiptLocation> {
    const line = JSON.stringify(entry);
    return this.appendLine(line);
  }

  private async lookupExisting(lookup: LearningTransactionLookup): Promise<LearningReceiptLookup> {
    try {
      return await this.receipts.lookup(lookup);
    } catch (error) {
      if (error instanceof LearningJournalError) throw error;
      throw new LearningJournalError(
        'io',
        `Failed to read learning journal receipts at ${this.journalPath}`,
        { cause: error },
      );
    }
  }

  private parseIdentityOrThrow(value: LearningTransactionIdentity): LearningTransactionIdentity {
    const identity = parseTransactionIdentity(value);
    if (identity === null) {
      throw new LearningJournalError(
        'invalid_receipt',
        'Learning journal receipt identity is malformed',
      );
    }
    return identity;
  }

  private normalizeEvents(events: readonly LearningJournalEvent[]): LearningJournalEvent[] {
    if (!Array.isArray(events) || events.length === 0) {
      throw new LearningJournalError(
        'invalid_event',
        'Learning journal accepted record requires at least one event',
      );
    }
    if (events.length > LEARNING_RECEIPT_MAX_EVENTS) {
      throw new LearningJournalError(
        'invalid_event',
        `Learning journal accepted record exceeds ${LEARNING_RECEIPT_MAX_EVENTS} events`,
      );
    }
    return events.map((event) => {
      const parsed = LearningJournalEventSchema.safeParse(event);
      if (!parsed.success) {
        throw new LearningJournalError(
          'invalid_event',
          'Learning journal event does not match the learning event schema',
        );
      }
      return parsed.data as LearningJournalEvent;
    });
  }

  private resolveExistingOutcome(existing: LearningReceiptLookup): LearningCommitOutcome | null {
    switch (existing.status) {
      case 'accepted':
      case 'refused':
        return { status: 'replayed', record: existing.record };
      case 'conflict':
        return { status: 'conflict', record: existing.record };
      case 'retired':
        return { status: 'retired', clientId: existing.clientId };
      default:
        return null;
    }
  }

  private async commitMutationCore(input: CommitMutationInput): Promise<LearningCommitOutcome> {
    await this.ensureLoaded();
    const identity = input.receipt === null ? null : this.parseIdentityOrThrow(input.receipt);
    if (identity !== null) {
      const existing = this.resolveExistingOutcome(await this.lookupExisting(identity));
      if (existing !== null) return existing;
    }
    const events = this.normalizeEvents(input.events);
    const syncId = input.syncId;
    if (!Number.isSafeInteger(syncId) || syncId < 0) {
      throw new LearningJournalError(
        'invalid_event',
        'Learning journal sync position must be a non-negative safe integer',
      );
    }
    if (syncId <= this.maxSyncIdValue) {
      throw new LearningJournalError(
        'sequence',
        `Learning journal sync position ${syncId} must advance past committed max ${this.maxSyncIdValue}`,
      );
    }
    if (this.lastSeqValue >= Number.MAX_SAFE_INTEGER) {
      throw new LearningJournalError(
        'sequence',
        `Learning journal at ${this.journalPath} sequence space is exhausted`,
      );
    }
    const record: LearningAcceptedRecord = {
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq: this.lastSeqValue + 1,
      recordedAt: this.timestamp(),
      outcome: 'accepted',
      events,
      syncId,
      maxSyncId: syncId,
      receipt: identity,
    };
    const location = await this.appendEntry(record);
    this.lastSeqValue = record.seq;
    this.maxSyncIdValue = record.maxSyncId;
    this.needsSeparatorValue = false;
    this.repairOffsetValue = null;
    this.receipts.indexMutation(record, location);
    return { status: 'committed', record };
  }

  /** Commits one accepted mutation atomically with its receipt and reserved sync position. */
  commitMutation(input: CommitMutationInput): Promise<LearningCommitOutcome> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(() => this.commitMutationCore(input));
  }

  private async commitRefusalCore(input: CommitRefusalInput): Promise<LearningCommitOutcome> {
    await this.ensureLoaded();
    const identity = this.parseIdentityOrThrow(input.receipt);
    const existing = this.resolveExistingOutcome(await this.lookupExisting(identity));
    if (existing !== null) return existing;
    const parsedError = SyncErrorEnvelopeSchema.safeParse(input.error);
    if (!parsedError.success) {
      throw new LearningJournalError(
        'invalid_event',
        'Learning journal refusal error does not match the sync error schema',
      );
    }
    if (this.lastSeqValue >= Number.MAX_SAFE_INTEGER) {
      throw new LearningJournalError(
        'sequence',
        `Learning journal at ${this.journalPath} sequence space is exhausted`,
      );
    }
    const record: LearningRefusedRecord = {
      schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
      seq: this.lastSeqValue + 1,
      recordedAt: this.timestamp(),
      outcome: 'refused',
      events: [],
      syncId: null,
      maxSyncId: this.maxSyncIdValue,
      receipt: identity,
      error: parsedError.data as SyncErrorEnvelope,
    };
    const location = await this.appendEntry(record);
    this.lastSeqValue = record.seq;
    this.needsSeparatorValue = false;
    this.repairOffsetValue = null;
    this.receipts.indexMutation(record, location);
    return { status: 'committed', record };
  }

  /** Commits a definitive domain refusal atomically without occupying a sync position. */
  commitRefusal(input: CommitRefusalInput): Promise<LearningCommitOutcome> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(() => this.commitRefusalCore(input));
  }

  private async findRetiredSession(clientId: string): Promise<LearningSessionRetiredRecord | null> {
    try {
      return await this.receipts.findSessionRetired(clientId);
    } catch (error) {
      if (error instanceof LearningJournalError) throw error;
      throw new LearningJournalError(
        'io',
        `Failed to read learning journal session fences at ${this.journalPath}`,
        { cause: error },
      );
    }
  }

  /** Persists a session retirement fence; repeated calls return the existing fence record. */
  commitSessionRetired(input: CommitSessionRetiredInput): Promise<LearningSessionRetiredRecord> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(async () => {
      await this.ensureLoaded();
      const clientId = parseLearningClientId(input.clientId);
      if (clientId === null) {
        throw new LearningJournalError(
          'invalid_event',
          'Learning journal retired session identity is malformed',
        );
      }
      let reason: string | null = null;
      if (input.reason !== undefined && input.reason !== null) {
        if (
          typeof input.reason !== 'string' ||
          input.reason.length > LEARNING_RECEIPT_REASON_MAX_LENGTH
        ) {
          throw new LearningJournalError(
            'invalid_event',
            'Learning journal retired session reason is malformed',
          );
        }
        reason = input.reason;
      }
      const existing = await this.findRetiredSession(clientId);
      if (existing !== null) return existing;
      if (this.lastSeqValue >= Number.MAX_SAFE_INTEGER) {
        throw new LearningJournalError(
          'sequence',
          `Learning journal at ${this.journalPath} sequence space is exhausted`,
        );
      }
      const record: LearningSessionRetiredRecord = {
        schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
        seq: this.lastSeqValue + 1,
        recordedAt: this.timestamp(),
        outcome: 'session_retired',
        events: [],
        syncId: null,
        maxSyncId: this.maxSyncIdValue,
        clientId,
        reason,
      };
      const location = await this.appendEntry(record);
      this.lastSeqValue = record.seq;
      this.needsSeparatorValue = false;
      this.repairOffsetValue = null;
      this.receipts.indexRetired(record, location);
      return record;
    });
  }

  /** Resolves a receipt by identity from the bounded cache or the retained journal on disk. */
  lookupReceipt(
    lookup: LearningTransactionLookup,
    options?: { fresh?: boolean },
  ): Promise<LearningReceiptLookup> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(async () => {
      if (options?.fresh === true) {
        await this.readFromDisk({ prepareBackup: false, requireClean: false });
        this.receipts.clearCache();
      } else {
        await this.ensureLoaded();
      }
      return this.lookupExisting(lookup);
    });
  }

  /** Re-reads committed records after an uncertain write and resolves by identity. */
  recoverCommit(identity: LearningTransactionIdentity): Promise<LearningReceiptLookup> {
    return this.lookupReceipt(
      {
        clientId: identity.clientId,
        transactionId: identity.transactionId,
        binding: identity.binding,
      },
      { fresh: true },
    );
  }

  /** Checks the durable session retirement fence without inventing a transaction id. */
  isSessionRetired(clientId: string): Promise<boolean> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(async () => {
      await this.ensureLoaded();
      try {
        return await this.receipts.isRetired(clientId);
      } catch (error) {
        if (error instanceof LearningJournalError) throw error;
        throw new LearningJournalError(
          'io',
          `Failed to read learning journal session fences at ${this.journalPath}`,
          { cause: error },
        );
      }
    });
  }

  /** Legacy convenience for local writes: commits accepted with receipt=null and maxSyncId+1. */
  append(event: LearningJournalEvent): Promise<LearningAcceptedRecord> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (this.maxSyncIdValue >= Number.MAX_SAFE_INTEGER) {
        throw new LearningJournalError(
          'sequence',
          `Learning journal at ${this.journalPath} sync position space is exhausted`,
        );
      }
      const outcome = await this.commitMutationCore({
        receipt: null,
        events: [event],
        syncId: this.maxSyncIdValue + 1,
      });
      if (outcome.status !== 'committed' || outcome.record.outcome !== 'accepted') {
        throw new LearningJournalError(
          'invalid_event',
          'Local learning journal append did not commit an accepted record',
        );
      }
      return outcome.record;
    });
  }

  /** Atomically writes a snapshot for a committed journal sequence prefix. */
  writeSnapshot(
    journalSeq: number,
    state: SerializedLearningState,
    maxSyncId?: number,
    stepReceipts?: readonly StudyStepReceipt[],
  ): Promise<LearningSnapshot> {
    if (this.closed) return Promise.reject(this.closedError());
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!Number.isSafeInteger(journalSeq) || journalSeq < 0 || journalSeq > this.lastSeqValue) {
        throw new LearningJournalError(
          'invalid_snapshot',
          `Learning snapshot sequence ${journalSeq} is outside the committed journal prefix`,
        );
      }
      const normalizedState = parseSerializedLearningState(state);
      if (normalizedState === null) {
        throw new LearningJournalError('invalid_snapshot', 'Learning snapshot state is malformed');
      }
      const boundaryMaxSyncId = maxSyncId ?? this.maxSyncIdValue;
      if (
        !Number.isSafeInteger(boundaryMaxSyncId) ||
        boundaryMaxSyncId < 0 ||
        boundaryMaxSyncId > this.maxSyncIdValue
      ) {
        throw new LearningJournalError(
          'invalid_snapshot',
          `Learning snapshot max sync position ${boundaryMaxSyncId} is outside the committed journal prefix`,
        );
      }
      const normalizedReceipts = normalizeSnapshotReceipts(stepReceipts, boundaryMaxSyncId);
      const snapshot: LearningSnapshot = {
        schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
        journalSeq,
        maxSyncId: boundaryMaxSyncId,
        state: normalizedState,
        ...(normalizedReceipts !== undefined ? { stepReceipts: normalizedReceipts } : {}),
      };
      const content = JSON.stringify(snapshot);
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
      } catch (error) {
        throw new LearningJournalError(
          'io',
          `Failed to create learning journal directory at ${this.directory}`,
          { cause: error },
        );
      }
      const tempPath = `${this.snapshotPath}.tmp-${randomUUID()}`;
      try {
        await writeDurableFile(tempPath, content, 'wx');
        await rename(tempPath, this.snapshotPath);
        await syncDirectory(this.directory);
      } catch (error) {
        try {
          await unlink(tempPath);
        } catch (cleanupError) {
          if (!isNotFoundError(cleanupError)) this.report(cleanupError, 'snapshot:cleanup');
        }
        throw new LearningJournalError(
          'io',
          `Failed to write learning snapshot at ${this.snapshotPath}`,
          { cause: error },
        );
      }
      return snapshot;
    });
  }

  /** Waits for queued writes. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** Stops accepting new writes after the already-queued ones settle. */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}

/** Read-only validation for backup import; never repairs or writes a pre-upgrade backup. */
export async function validateLearningJournal(dataDir: string): Promise<LearningJournalLoadResult> {
  const journal = new LearningJournal({ dataDir, onError: () => {} });
  return journal.validate();
}

/** Read-only receipt lookup against a journal directory, for backup/restore verification. */
export async function lookupLearningReceipt(
  dataDir: string,
  lookup: LearningTransactionLookup,
): Promise<LearningReceiptLookup> {
  const paths = learningJournalPaths(dataDir);
  const store = new LearningReceiptStore({
    journalPath: paths.journalPath,
    parseLine: (line, lineNumber, complete) =>
      parseScanLine(paths.journalPath, line, lineNumber, complete),
  });
  try {
    await store.rebuildFromFile();
    return await store.lookup(lookup);
  } catch (error) {
    if (error instanceof LearningJournalError) throw error;
    throw new LearningJournalError(
      'io',
      `Failed to read learning journal receipts at ${paths.journalPath}`,
      { cause: error },
    );
  }
}
