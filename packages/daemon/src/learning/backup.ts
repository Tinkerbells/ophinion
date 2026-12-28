// Consistent learning store backup, validated clean restore and pre-migration snapshots.
//
// A backup is a directory containing a manifest plus the learning-store tree at one committed
// journal position. The manifest is written last and pins every file's size and SHA-256, so a
// partial export is never a valid backup. Restore validates versions, checksums, journal sequence,
// snapshot + tail replay and the sync-id boundary in a fresh staging directory before atomically
// switching `<dataDir>/learning` into place.

import { createHash, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  ATTEMPT_RECORDED_EVENT_TYPE,
  LEARNING_SCHEMA_VERSION,
} from '@ophinion/protocol/learning/descriptor';
import {
  LEARNING_JOURNAL_SCHEMA_VERSION,
  LEARNING_SNAPSHOT_SCHEMA_VERSION,
  LearningJournalError,
  LearningSchemaError,
  learningJournalPaths,
  validateLearningJournal,
  type LearningJournalLoadResult,
  type LearningSnapshot,
} from './journal.js';
import {
  createInitialState,
  parseSerializedLearningState,
  replayEvents,
  restoreState,
  serializeState,
  type SerializedLearningState,
} from './model.js';
import {
  parseStudyStepReceipts,
  mergeStudyStepReceipt,
  studyStepReceiptFromAttemptPayload,
  studyStepReceiptsForSnapshot,
  type StudyStepReceipt,
} from './study.js';

export const LEARNING_BACKUP_FORMAT_VERSION = 1 as const;
export const LEARNING_BACKUP_MANIFEST_FILE = 'manifest.json';
export const LEARNING_BACKUP_STORE_DIR = 'learning';
export const LEARNING_BACKUP_JOURNAL_FILE = 'journal.jsonl';
export const LEARNING_BACKUP_SNAPSHOT_FILE = 'snapshot.json';

export type LearningBackupErrorCode =
  | 'io'
  | 'malformed'
  | 'unsupported_version'
  | 'inconsistent'
  | 'invalid_arguments'
  | 'target_exists';

export class LearningBackupError extends Error {
  readonly code: LearningBackupErrorCode;

  constructor(code: LearningBackupErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LearningBackupError';
    this.code = code;
  }
}

export interface LearningBackupFile {
  /** File path relative to the backup's `learning/` directory, `/`-separated. */
  path: string;
  bytes: number;
  sha256: string;
}

export interface LearningBackupManifest {
  formatVersion: typeof LEARNING_BACKUP_FORMAT_VERSION;
  schemaVersion: number;
  /** Last committed journal sequence included in this backup. */
  commitSeq: number;
  /** Journal sequence embedded in the backup snapshot; the tail runs `snapshotSeq+1..commitSeq`. */
  snapshotSeq: number;
  /** Highest daemon-global sync id committed through `commitSeq`. */
  maxSyncId: number;
  /** SHA-256 of the canonical serialized state at `commitSeq`. */
  stateSha256: string;
  exportedAt: string;
  label?: string;
  files: LearningBackupFile[];
}

export type LearningBackupSnapshot =
  | LearningSnapshot
  | {
      schemaVersion: typeof LEARNING_SCHEMA_VERSION;
      journalSeq: number;
      state: SerializedLearningState;
      stepReceipts?: StudyStepReceipt[];
    };

export interface ExportLearningBackupOptions {
  /** Source daemon data directory containing `learning/`. Must be quiescent during export. */
  dataDir: string;
  /** New backup directory. Must be absent or an empty directory. */
  destination: string;
  /** Store snapshot at `snapshot.journalSeq` (at or before the commit boundary). */
  snapshot: LearningBackupSnapshot;
  /** Commit boundary to export. Defaults to `snapshot.journalSeq`. */
  commitSeq?: number;
  exportedAt?: string;
  label?: string;
}

export interface ExportLearningBackupFromStoreOptions {
  dataDir: string;
  destination: string;
  exportedAt?: string;
  label?: string;
}

export interface RestoreLearningBackupOptions {
  /** Backup directory previously produced by export. */
  source: string;
  /** Target data directory; its `learning/` store is replaced only after validation succeeds. */
  dataDir: string;
}

export interface RestoreLearningBackupResult {
  manifest: LearningBackupManifest;
  commitSeq: number;
  snapshotSeq: number;
  maxSyncId: number;
  lastSeq: number;
  /** Restored data is a new history boundary: clients must discard stale cursors. */
  cursorResetRequired: true;
}

interface StagedBackupFile {
  path: string;
  bytes: Buffer;
}

interface ValidatedStore {
  stateSha256: string;
  maxSyncId: number;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TEMP_NAME_PATTERN = /(?:^|\.)tmp(?:-|$)/;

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

function sha256Bytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.endsWith('/')) return false;
  const segments = path.split('/');
  return segments.every(
    (segment) => SAFE_SEGMENT.test(segment) && segment !== '.' && segment !== '..',
  );
}

function mapJournalError(error: unknown): LearningBackupError {
  if (error instanceof LearningBackupError) return error;
  if (error instanceof LearningSchemaError) {
    return new LearningBackupError('unsupported_version', error.message, { cause: error });
  }
  if (error instanceof LearningJournalError) {
    return new LearningBackupError(
      error.code === 'schema' ? 'unsupported_version' : 'malformed',
      error.message,
      { cause: error },
    );
  }
  return new LearningBackupError('malformed', 'Learning store could not be loaded', {
    cause: error,
  });
}

function normalizeSnapshot(raw: unknown): LearningBackupSnapshot {
  if (!isPlainRecord(raw)) {
    throw new LearningBackupError('invalid_arguments', 'Backup snapshot must be an object');
  }
  const journalSeq = raw.journalSeq;
  if (!isNonNegativeSafeInteger(journalSeq)) {
    throw new LearningBackupError('invalid_arguments', 'Backup snapshot journalSeq is invalid');
  }
  const state = parseSerializedLearningState(raw.state);
  if (state === null) {
    throw new LearningBackupError('invalid_arguments', 'Backup snapshot state is malformed');
  }
  let stepReceipts: StudyStepReceipt[] | undefined;
  if (raw.stepReceipts !== undefined) {
    const parsedReceipts = parseStudyStepReceipts(raw.stepReceipts);
    if (parsedReceipts === null) {
      throw new LearningBackupError(
        'invalid_arguments',
        'Backup snapshot study step receipts are malformed',
      );
    }
    if (parsedReceipts.length > 0) stepReceipts = parsedReceipts;
  }
  const version = raw.schemaVersion;
  if (version === LEARNING_SCHEMA_VERSION) {
    return {
      schemaVersion: LEARNING_SCHEMA_VERSION,
      journalSeq,
      state,
      ...(stepReceipts !== undefined ? { stepReceipts } : {}),
    };
  }
  if (version !== LEARNING_SNAPSHOT_SCHEMA_VERSION) {
    throw new LearningBackupError(
      'invalid_arguments',
      'Backup snapshot schema version is unsupported',
    );
  }
  const maxSyncId = raw.maxSyncId;
  if (!isNonNegativeSafeInteger(maxSyncId)) {
    throw new LearningBackupError('invalid_arguments', 'Backup snapshot maxSyncId is invalid');
  }
  return {
    schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
    journalSeq,
    maxSyncId,
    state,
    ...(stepReceipts !== undefined ? { stepReceipts } : {}),
  };
}

function replayBoundaryState(
  snapshot: LearningSnapshot,
  events: LearningJournalLoadResult['events'],
): string {
  const base = restoreState(snapshot.state);
  const tail = events.filter((event) => event.seq > snapshot.journalSeq);
  let state;
  try {
    state = replayEvents(tail, base);
  } catch (error) {
    throw new LearningBackupError('malformed', 'Learning backup journal could not be replayed', {
      cause: error,
    });
  }
  const serialized = serializeState(state);
  if (parseSerializedLearningState(serialized) === null) {
    throw new LearningBackupError(
      'malformed',
      'Learning backup journal produces an invalid learning state',
    );
  }
  return JSON.stringify(serialized);
}

/** Read-only store validation shared by export staging and restore staging. */
async function validateStoreAgainstBoundary(
  dataDir: string,
  expected: {
    commitSeq: number;
    snapshotSeq: number;
    maxSyncId?: number;
    stateSha256?: string;
  },
): Promise<ValidatedStore> {
  let loaded: LearningJournalLoadResult;
  try {
    loaded = await validateLearningJournal(dataDir);
  } catch (error) {
    throw mapJournalError(error);
  }
  if (loaded.warnings.length > 0) {
    throw new LearningBackupError(
      'malformed',
      `Learning snapshot was rejected: ${loaded.warnings[0] ?? 'unknown reason'}`,
    );
  }
  if (loaded.snapshot === null) {
    throw new LearningBackupError('malformed', 'Learning store is missing a valid snapshot');
  }
  if (loaded.needsSeparator) {
    throw new LearningBackupError('malformed', 'Learning journal has an unterminated record');
  }
  if (loaded.snapshot.journalSeq !== expected.snapshotSeq) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning snapshot sequence ${loaded.snapshot.journalSeq} does not match expected ${expected.snapshotSeq}`,
    );
  }
  if (loaded.lastSeq !== expected.commitSeq) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning journal ends at ${loaded.lastSeq}, expected ${expected.commitSeq}`,
    );
  }
  if (loaded.entries.length !== expected.commitSeq) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning journal has ${loaded.entries.length} records, expected ${expected.commitSeq}`,
    );
  }
  if (!isNonNegativeSafeInteger(loaded.maxSyncId)) {
    throw new LearningBackupError('malformed', 'Learning store reports an invalid maxSyncId');
  }
  if (expected.maxSyncId !== undefined && loaded.maxSyncId !== expected.maxSyncId) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning store maxSyncId ${loaded.maxSyncId} does not match manifest ${expected.maxSyncId}`,
    );
  }
  const serializedState = replayBoundaryState(loaded.snapshot, loaded.events);
  const stateSha256 = sha256Bytes(Buffer.from(serializedState, 'utf8'));
  if (expected.stateSha256 !== undefined && stateSha256 !== expected.stateSha256) {
    throw new LearningBackupError(
      'inconsistent',
      'Learning store derived state does not match the expected state fingerprint',
    );
  }
  return {
    stateSha256,
    maxSyncId: loaded.maxSyncId,
  };
}

async function readOptionalFile(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw new LearningBackupError('io', `Failed to read ${path}`, { cause: error });
  }
}

async function listStoreFiles(storeDir: string): Promise<string[]> {
  const names: string[] = [];
  const walk = async (directory: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundError(error)) return;
      throw new LearningBackupError('io', `Failed to read learning store directory ${directory}`, {
        cause: error,
      });
    }
    for (const entry of entries) {
      if (TEMP_NAME_PATTERN.test(entry.name) || entry.name.startsWith('.')) continue;
      if (!SAFE_SEGMENT.test(entry.name) || entry.name === '.' || entry.name === '..') {
        throw new LearningBackupError(
          'inconsistent',
          `Learning store entry name ${entry.name} is not supported by backups`,
        );
      }
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(join(directory, entry.name), relative);
      } else if (entry.isFile()) {
        names.push(relative);
      } else {
        throw new LearningBackupError(
          'inconsistent',
          `Learning store contains a non-file entry ${relative}`,
        );
      }
    }
  };
  await walk(storeDir, '');
  return names.sort((left, right) => left.localeCompare(right));
}

function resolveStorePath(root: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new LearningBackupError(
      'malformed',
      `Learning backup path ${relativePath} is not a safe relative path`,
    );
  }
  return join(root, ...relativePath.split('/'));
}

async function stageSourceFiles(
  dataDir: string,
  snapshot: LearningBackupSnapshot,
  commitSeq: number,
): Promise<StagedBackupFile[]> {
  const paths = learningJournalPaths(dataDir);
  const files: StagedBackupFile[] = [
    {
      path: LEARNING_BACKUP_SNAPSHOT_FILE,
      bytes: Buffer.from(JSON.stringify(snapshot), 'utf8'),
    },
  ];
  const sourceJournal = await readOptionalFile(paths.journalPath);
  const sourceSnapshot = await readOptionalFile(paths.snapshotPath);
  const filesInStore = await listStoreFiles(paths.directory);
  if (sourceJournal === null && commitSeq !== 0) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning store at ${paths.directory} has no journal but commit position ${commitSeq}`,
    );
  }
  if (sourceSnapshot === null && snapshot.journalSeq !== commitSeq) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning store at ${paths.directory} has no snapshot for commit position ${commitSeq}`,
    );
  }
  files.push({
    path: LEARNING_BACKUP_JOURNAL_FILE,
    bytes: sourceJournal ?? Buffer.alloc(0),
  });
  for (const relative of filesInStore) {
    if (relative === LEARNING_BACKUP_SNAPSHOT_FILE || relative === LEARNING_BACKUP_JOURNAL_FILE) {
      continue;
    }
    const bytes = await readOptionalFile(resolveStorePath(paths.directory, relative));
    if (bytes === null) continue;
    files.push({ path: relative, bytes });
  }
  return files;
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

async function writeDurableFile(path: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectoryTree(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) await syncDirectoryTree(join(root, entry.name));
  }
  await syncDirectory(root);
}

async function writeTree(root: string, files: StagedBackupFile[]): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const path = resolveStorePath(root, file.path);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeDurableFile(path, file.bytes);
  }
}

async function ensureEmptyDestination(destination: string): Promise<void> {
  let info;
  try {
    info = await stat(destination);
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw new LearningBackupError('io', `Failed to inspect backup destination ${destination}`, {
      cause: error,
    });
  }
  if (!info.isDirectory()) {
    throw new LearningBackupError(
      'invalid_arguments',
      `Backup destination ${destination} is not a directory`,
    );
  }
  const entries = await readdir(destination);
  if (entries.length > 0) {
    throw new LearningBackupError('io', `Backup destination ${destination} is not empty`);
  }
}

function collectLoadedStudyReceipts(
  entries: LearningJournalLoadResult['entries'],
): StudyStepReceipt[] {
  const receipts = new Map<string, StudyStepReceipt>();
  for (const entry of entries) {
    if (entry.outcome !== 'accepted') continue;
    for (const event of entry.events) {
      if (event.type !== ATTEMPT_RECORDED_EVENT_TYPE) continue;
      const receipt = studyStepReceiptFromAttemptPayload(event.payload, entry.syncId);
      if (receipt === null) continue;
      if (mergeStudyStepReceipt(receipts, receipt) === 'conflict') {
        throw new LearningBackupError(
          'malformed',
          'Learning store has conflicting study step receipts',
        );
      }
    }
  }
  return studyStepReceiptsForSnapshot(receipts);
}

function buildFallbackSnapshot(
  loaded: LearningJournalLoadResult,
  legacyOnly: boolean,
  state: SerializedLearningState,
): LearningBackupSnapshot {
  if (legacyOnly) {
    return {
      schemaVersion: LEARNING_SCHEMA_VERSION,
      journalSeq: loaded.lastSeq,
      state,
    };
  }
  const stepReceipts = collectLoadedStudyReceipts(loaded.entries);
  return {
    schemaVersion: LEARNING_SNAPSHOT_SCHEMA_VERSION,
    journalSeq: loaded.lastSeq,
    maxSyncId: loaded.maxSyncId,
    state,
    ...(stepReceipts.length > 0 ? { stepReceipts } : {}),
  };
}

async function validateExportOptions(
  options: ExportLearningBackupOptions,
): Promise<{ snapshot: LearningBackupSnapshot; commitSeq: number; exportedAt: string }> {
  if (
    !isPlainRecord(options) ||
    typeof options.dataDir !== 'string' ||
    options.dataDir.trim().length === 0 ||
    typeof options.destination !== 'string' ||
    options.destination.trim().length === 0
  ) {
    throw new LearningBackupError(
      'invalid_arguments',
      'Backup export requires dataDir and destination',
    );
  }
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  if (typeof exportedAt !== 'string' || !Number.isFinite(Date.parse(exportedAt))) {
    throw new LearningBackupError('invalid_arguments', 'Backup exportedAt must be a timestamp');
  }
  if (options.label !== undefined && typeof options.label !== 'string') {
    throw new LearningBackupError('invalid_arguments', 'Backup label must be a string');
  }
  const snapshot = normalizeSnapshot(options.snapshot);
  const commitSeq = options.commitSeq ?? snapshot.journalSeq;
  if (!isNonNegativeSafeInteger(commitSeq)) {
    throw new LearningBackupError(
      'invalid_arguments',
      'Backup commitSeq must be a non-negative integer',
    );
  }
  if (snapshot.journalSeq > commitSeq) {
    throw new LearningBackupError(
      'invalid_arguments',
      `Backup snapshot sequence ${snapshot.journalSeq} is ahead of commitSeq ${commitSeq}`,
    );
  }
  return { snapshot, commitSeq, exportedAt };
}

async function writeStagedBackup(
  destination: string,
  manifest: LearningBackupManifest,
  files: StagedBackupFile[],
): Promise<void> {
  const target = resolve(destination);
  await ensureEmptyDestination(target);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staging = join(parent, `.ophinion-backup-${randomUUID()}`);
  try {
    await writeTree(join(staging, LEARNING_BACKUP_STORE_DIR), files);
    await writeDurableFile(
      join(staging, LEARNING_BACKUP_MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await syncDirectoryTree(staging);
    // Never delete files added by another writer while the backup was being staged.
    if (process.platform === 'win32') {
      try {
        await rmdir(target);
      } catch (error) {
        if (!isNotFoundError(error)) throw error;
      }
    }
    await rename(staging, target);
    try {
      await syncDirectory(parent);
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      await syncDirectory(parent).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof LearningBackupError) throw error;
    throw new LearningBackupError('io', `Failed to write learning backup at ${target}`, {
      cause: error,
    });
  }
}

/**
 * Exports a consistent backup at one commit position. Reads the quiescent source store, writes a
 * fresh staging directory, validates snapshot + journal tail + replay, then publishes the manifest.
 */
export async function exportLearningBackup(
  options: ExportLearningBackupOptions,
): Promise<LearningBackupManifest> {
  const { snapshot, commitSeq, exportedAt } = await validateExportOptions(options);
  const files = await stageSourceFiles(options.dataDir, snapshot, commitSeq);
  const scratchParent = await mkdtemp(join(tmpdir(), 'ophinion-learning-backup-src-'));
  let validated: ValidatedStore;
  try {
    await writeTree(join(scratchParent, LEARNING_BACKUP_STORE_DIR), files);
    validated = await validateStoreAgainstBoundary(scratchParent, {
      commitSeq,
      snapshotSeq: snapshot.journalSeq,
    });
  } finally {
    await rm(scratchParent, { recursive: true, force: true }).catch(() => undefined);
  }
  const manifest: LearningBackupManifest = {
    formatVersion: LEARNING_BACKUP_FORMAT_VERSION,
    schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
    commitSeq,
    snapshotSeq: snapshot.journalSeq,
    maxSyncId: validated.maxSyncId,
    stateSha256: validated.stateSha256,
    exportedAt,
    ...(options.label !== undefined ? { label: options.label } : {}),
    files: files.map((file) => ({
      path: file.path,
      bytes: file.bytes.length,
      sha256: sha256Bytes(file.bytes),
    })),
  };
  await writeStagedBackup(options.destination, manifest, files);
  return manifest;
}

/**
 * Exports a backup directly from an on-disk store. Intended for pre-migration snapshots taken
 * before a forward migration mutates the store; uses the newest valid snapshot plus journal tail.
 */
export async function exportLearningBackupFromStore(
  options: ExportLearningBackupFromStoreOptions,
): Promise<LearningBackupManifest> {
  if (
    !isPlainRecord(options) ||
    typeof options.dataDir !== 'string' ||
    options.dataDir.trim().length === 0 ||
    typeof options.destination !== 'string' ||
    options.destination.trim().length === 0
  ) {
    throw new LearningBackupError(
      'invalid_arguments',
      'Backup export requires dataDir and destination',
    );
  }
  let loaded: LearningJournalLoadResult;
  try {
    loaded = await validateLearningJournal(options.dataDir);
  } catch (error) {
    throw mapJournalError(error);
  }
  if (loaded.warnings.length > 0) {
    throw new LearningBackupError(
      'malformed',
      `Learning store snapshot was rejected: ${loaded.warnings[0] ?? 'unknown reason'}`,
    );
  }
  if (loaded.needsSeparator) {
    throw new LearningBackupError('inconsistent', 'Learning store has an unterminated record');
  }
  const legacyOnly =
    loaded.entries.length > 0 && loaded.entries.every((entry) => entry.outcome === 'legacy');
  let snapshot: LearningBackupSnapshot;
  if (legacyOnly && loaded.snapshot !== null) {
    // Keep the pre-migration snapshot readable by the previous binary during rollback.
    snapshot = {
      schemaVersion: LEARNING_SCHEMA_VERSION,
      journalSeq: loaded.snapshot.journalSeq,
      state: loaded.snapshot.state,
    };
  } else if (loaded.snapshot !== null) {
    snapshot = loaded.snapshot;
  } else {
    const state = replayEvents(loaded.events, createInitialState());
    const serialized = serializeState(state);
    if (parseSerializedLearningState(serialized) === null) {
      throw new LearningBackupError('malformed', 'Learning store state is invalid');
    }
    snapshot = buildFallbackSnapshot(loaded, legacyOnly, serialized);
  }
  return exportLearningBackup({
    dataDir: options.dataDir,
    destination: options.destination,
    snapshot,
    commitSeq: loaded.lastSeq,
    ...(options.exportedAt !== undefined ? { exportedAt: options.exportedAt } : {}),
    ...(options.label !== undefined ? { label: options.label } : {}),
  });
}

function validateManifestFiles(raw: unknown): LearningBackupFile[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new LearningBackupError('malformed', 'Learning backup manifest files are missing');
  }
  const files: LearningBackupFile[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      throw new LearningBackupError('malformed', 'Learning backup manifest file entry is invalid');
    }
    const path = entry.path;
    if (typeof path !== 'string' || !isSafeRelativePath(path) || seen.has(path)) {
      throw new LearningBackupError(
        'malformed',
        `Learning backup manifest has an invalid or duplicate file path ${String(path)}`,
      );
    }
    if (!isNonNegativeSafeInteger(entry.bytes)) {
      throw new LearningBackupError('malformed', `Learning backup file ${path} has invalid size`);
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
      throw new LearningBackupError('malformed', `Learning backup file ${path} has invalid sha256`);
    }
    seen.add(path);
    files.push({ path, bytes: entry.bytes, sha256: entry.sha256 });
  }
  for (const required of [LEARNING_BACKUP_JOURNAL_FILE, LEARNING_BACKUP_SNAPSHOT_FILE]) {
    if (!seen.has(required)) {
      throw new LearningBackupError('malformed', `Learning backup manifest is missing ${required}`);
    }
  }
  return files;
}

function validateManifest(raw: unknown, source: string): LearningBackupManifest {
  if (!isPlainRecord(raw)) {
    throw new LearningBackupError(
      'malformed',
      `Learning backup manifest at ${source} is not an object`,
    );
  }
  const formatVersion = raw.formatVersion;
  if (typeof formatVersion !== 'number' || !Number.isSafeInteger(formatVersion)) {
    throw new LearningBackupError('malformed', 'Learning backup manifest formatVersion is invalid');
  }
  if (formatVersion > LEARNING_BACKUP_FORMAT_VERSION) {
    throw new LearningBackupError(
      'unsupported_version',
      `Learning backup at ${source} uses newer format version ${formatVersion} (supported: ${LEARNING_BACKUP_FORMAT_VERSION})`,
    );
  }
  if (formatVersion !== LEARNING_BACKUP_FORMAT_VERSION) {
    throw new LearningBackupError(
      'unsupported_version',
      `Learning backup at ${source} uses unsupported format version ${formatVersion}`,
    );
  }
  const schemaVersion = raw.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isSafeInteger(schemaVersion)) {
    throw new LearningBackupError('malformed', 'Learning backup manifest schemaVersion is invalid');
  }
  if (schemaVersion > LEARNING_JOURNAL_SCHEMA_VERSION) {
    throw new LearningBackupError(
      'unsupported_version',
      `Learning backup at ${source} uses newer schema version ${schemaVersion} (supported: ${LEARNING_JOURNAL_SCHEMA_VERSION})`,
    );
  }
  if (schemaVersion !== LEARNING_JOURNAL_SCHEMA_VERSION) {
    throw new LearningBackupError(
      'unsupported_version',
      `Learning backup at ${source} uses unsupported schema version ${schemaVersion} (supported: ${LEARNING_JOURNAL_SCHEMA_VERSION})`,
    );
  }
  const commitSeq = raw.commitSeq;
  const snapshotSeq = raw.snapshotSeq;
  const maxSyncId = raw.maxSyncId;
  if (
    !isNonNegativeSafeInteger(commitSeq) ||
    !isNonNegativeSafeInteger(snapshotSeq) ||
    !isNonNegativeSafeInteger(maxSyncId)
  ) {
    throw new LearningBackupError(
      'malformed',
      'Learning backup manifest commit positions are invalid',
    );
  }
  if (snapshotSeq > commitSeq) {
    throw new LearningBackupError(
      'inconsistent',
      `Learning backup snapshot sequence ${snapshotSeq} is ahead of commit position ${commitSeq}`,
    );
  }
  if (typeof raw.stateSha256 !== 'string' || !SHA256_PATTERN.test(raw.stateSha256)) {
    throw new LearningBackupError('malformed', 'Learning backup manifest stateSha256 is invalid');
  }
  if (typeof raw.exportedAt !== 'string' || !Number.isFinite(Date.parse(raw.exportedAt))) {
    throw new LearningBackupError('malformed', 'Learning backup manifest exportedAt is invalid');
  }
  if (raw.label !== undefined && typeof raw.label !== 'string') {
    throw new LearningBackupError('malformed', 'Learning backup manifest label is invalid');
  }
  return {
    formatVersion: LEARNING_BACKUP_FORMAT_VERSION,
    schemaVersion: LEARNING_JOURNAL_SCHEMA_VERSION,
    commitSeq,
    snapshotSeq,
    maxSyncId,
    stateSha256: raw.stateSha256,
    exportedAt: raw.exportedAt,
    ...(raw.label !== undefined ? { label: raw.label } : {}),
    files: validateManifestFiles(raw.files),
  };
}

async function readBackupManifest(source: string): Promise<LearningBackupManifest> {
  const manifestPath = join(resolve(source), LEARNING_BACKUP_MANIFEST_FILE);
  let content: string;
  try {
    content = await readFile(manifestPath, 'utf8');
  } catch (error) {
    throw new LearningBackupError(
      'io',
      `Failed to read learning backup manifest at ${manifestPath}`,
      {
        cause: error,
      },
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (error) {
    throw new LearningBackupError(
      'malformed',
      `Learning backup manifest at ${manifestPath} is not valid JSON`,
      { cause: error },
    );
  }
  return validateManifest(raw, manifestPath);
}

async function verifyBackupFiles(
  source: string,
  manifest: LearningBackupManifest,
): Promise<StagedBackupFile[]> {
  const root = join(resolve(source), LEARNING_BACKUP_STORE_DIR);
  const files: StagedBackupFile[] = [];
  for (const file of manifest.files) {
    const path = resolveStorePath(root, file.path);
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      throw new LearningBackupError('io', `Learning backup file ${path} is missing`, {
        cause: error,
      });
    }
    if (!info.isFile()) {
      throw new LearningBackupError(
        'malformed',
        `Learning backup entry ${file.path} is not a file`,
      );
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(path);
    } catch (error) {
      throw new LearningBackupError('io', `Failed to read learning backup file ${path}`, {
        cause: error,
      });
    }
    if (bytes.length !== file.bytes || sha256Bytes(bytes) !== file.sha256) {
      throw new LearningBackupError(
        'inconsistent',
        `Learning backup file ${file.path} does not match its manifest checksum`,
      );
    }
    files.push({ path: file.path, bytes });
  }
  return files;
}

async function ensureFreshLearningStore(dataDir: string): Promise<string> {
  const target = join(resolve(dataDir), LEARNING_BACKUP_STORE_DIR);
  try {
    await lstat(target);
  } catch (error) {
    if (isNotFoundError(error)) return target;
    throw new LearningBackupError('io', `Failed to inspect restore target ${target}`, {
      cause: error,
    });
  }
  throw new LearningBackupError(
    'target_exists',
    `Learning restore requires a fresh data directory: ${target} already exists`,
  );
}

function validateRestoreArguments(options: RestoreLearningBackupOptions): void {
  if (
    !isPlainRecord(options) ||
    typeof options.source !== 'string' ||
    options.source.trim().length === 0 ||
    typeof options.dataDir !== 'string' ||
    options.dataDir.trim().length === 0
  ) {
    throw new LearningBackupError(
      'invalid_arguments',
      'Backup restore requires source and dataDir',
    );
  }
}

/**
 * Validates a backup completely (version, manifest, checksums, journal sequence, snapshot + tail
 * replay, sync-id boundary) in a fresh staging directory, then installs it into
 * `<dataDir>/learning` with a single rename. The target `learning/` directory must not exist;
 * an existing store is refused rather than overwritten.
 */
export async function restoreLearningBackup(
  options: RestoreLearningBackupOptions,
): Promise<RestoreLearningBackupResult> {
  validateRestoreArguments(options);
  const manifest = await readBackupManifest(options.source);
  const dataDir = resolve(options.dataDir);
  const target = await ensureFreshLearningStore(dataDir);
  const files = await verifyBackupFiles(options.source, manifest);
  const stagingRoot = join(dataDir, `.restore-staging-${randomUUID()}`);
  const stagedStore = join(stagingRoot, LEARNING_BACKUP_STORE_DIR);
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeTree(stagedStore, files);
    await syncDirectoryTree(stagingRoot);
    await validateStoreAgainstBoundary(stagingRoot, {
      commitSeq: manifest.commitSeq,
      snapshotSeq: manifest.snapshotSeq,
      maxSyncId: manifest.maxSyncId,
      stateSha256: manifest.stateSha256,
    });
    await rename(stagedStore, target);
    try {
      await syncDirectory(dataDir);
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => undefined);
      await syncDirectory(dataDir).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    if (error instanceof LearningBackupError) throw error;
    throw new LearningBackupError('io', `Failed to restore learning backup into ${dataDir}`, {
      cause: error,
    });
  } finally {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
  return {
    manifest,
    commitSeq: manifest.commitSeq,
    snapshotSeq: manifest.snapshotSeq,
    maxSyncId: manifest.maxSyncId,
    lastSeq: manifest.commitSeq,
    cursorResetRequired: true,
  };
}
