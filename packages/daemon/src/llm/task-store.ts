import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import {
  TASK_STATUSES,
  type PermissionRequest,
  type PermissionResolution,
  type TaskRecord,
  type TaskRequest,
  type TaskStatus,
} from '@ophinion/protocol/llm/descriptor';
import { UsageLedger, UsageLedgerUnavailableError } from './usage-ledger.js';

export const TASK_STORE_SCHEMA_VERSION = 2;
export const LEGACY_TASK_STORE_SCHEMA_VERSION = 1;
export const DEFAULT_TASK_RETENTION_MAX_COMPLETED = 10_000;
export const DEFAULT_TASK_RETENTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TASK_RETENTION_MAX_COMPLETED = 50_000;
export const MAX_TASK_RETENTION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_PENDING_PERMISSIONS = 256;
export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 16_000;
export const DEFAULT_COMPACTION_THRESHOLD = 10_000;

const CANONICAL_JSON_MAX_DEPTH = 64;
const WAL_EVENT_KINDS = ['task', 'task-remove', 'permission', 'permission-clear'] as const;
export type TaskStoreWalEventKind = (typeof WAL_EVENT_KINDS)[number];

const PERMISSION_STATUSES = ['pending', 'resolved', 'expired'] as const;
export type PendingPermissionStatus = (typeof PERMISSION_STATUSES)[number];

const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'queued',
  'running',
  'awaiting_permission',
]);

export interface TaskStoreFileHandle {
  writeFile(data: string, encoding: 'utf8'): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Minimal filesystem seam so store durability and failures can be injected in tests. */
export interface TaskStoreFs {
  mkdir(path: string, options: { recursive: true }): Promise<void>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  open(path: string, flags: 'a' | 'w' | 'r'): Promise<TaskStoreFileHandle>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
  readdir?(path: string): Promise<string[]>;
  stat?(path: string): Promise<{ mtimeMs: number }>;
}

export const nodeTaskStoreFs: TaskStoreFs = {
  async mkdir(path, options) {
    await nodeFs.mkdir(path, options);
  },
  readFile(path, encoding) {
    return nodeFs.readFile(path, encoding);
  },
  async open(path, flags) {
    const handle = await nodeFs.open(path, flags);
    return {
      writeFile(data, encoding) {
        return handle.writeFile(data, encoding);
      },
      sync() {
        return handle.sync();
      },
      close() {
        return handle.close();
      },
    };
  },
  rename(oldPath, newPath) {
    return nodeFs.rename(oldPath, newPath);
  },
  unlink(path) {
    return nodeFs.unlink(path);
  },
  readdir(path) {
    return nodeFs.readdir(path);
  },
  async stat(path) {
    const info = await nodeFs.stat(path);
    return { mtimeMs: info.mtimeMs };
  },
};

export interface TaskStoreErrorContext {
  operation:
    | 'load'
    | 'append'
    | 'compact'
    | 'quarantine'
    | 'flush'
    | 'permission'
    | 'snapshot'
    | 'migrate'
    | 'usage-load'
    | 'usage-append'
    | 'usage-compact'
    | 'usage-snapshot'
    | 'usage-retire'
    | 'usage-repair'
    | 'usage-outbox';
  path?: string;
  line?: number;
  taskId?: string;
}

export type TaskStoreErrorReporter = (error: unknown, context: TaskStoreErrorContext) => void;

export interface TaskStoreRetentionOptions {
  maxCompleted?: number;
  ttlMs?: number;
}

export interface TaskStoreOptions {
  /** Daemon data directory; the WAL lives under `<dataDir>/llm/tasks.log`. */
  dataDir: string;
  clock?: () => number;
  fs?: TaskStoreFs;
  reporter?: TaskStoreErrorReporter;
  retention?: TaskStoreRetentionOptions;
  maxPendingPermissions?: number;
  idempotencyMaxEntries?: number;
  compactionThreshold?: number;
}

export interface PendingPermissionRecord {
  request: PermissionRequest;
  status: PendingPermissionStatus;
  resolution?: PermissionResolution;
  updatedAt: string;
}

interface WalEnvelope {
  v: number;
  kind: TaskStoreWalEventKind;
  checksum: string;
  payload: unknown;
}

interface PermissionClearPayload {
  taskId?: string;
  requestId?: string;
}

export class UnsupportedTaskStoreSchemaVersionError extends Error {
  constructor(
    readonly foundVersion: number,
    readonly supportedVersion: number,
  ) {
    super(`Task store schema version ${foundVersion} is newer than supported ${supportedVersion}`);
    this.name = 'UnsupportedTaskStoreSchemaVersionError';
  }
}

const defaultReporter: TaskStoreErrorReporter = (error, context) => {
  console.error('[task-store]', context.operation, context.path ?? '', context.taskId ?? '', error);
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return isObject(error) && error.code === code;
}

function stringifyCanonical(value: unknown, depth: number): string {
  if (depth > CANONICAL_JSON_MAX_DEPTH) {
    throw new Error('Canonical JSON value exceeds maximum depth');
  }
  if (value === undefined) return 'null';
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Canonical JSON does not support non-finite numbers');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const entries = value.map((entry) => stringifyCanonical(entry, depth + 1));
    return `[${entries.join(',')}]`;
  }
  if (isObject(value)) {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    const entries = keys.map(
      (key) => `${JSON.stringify(key)}:${stringifyCanonical(value[key], depth + 1)}`,
    );
    return `{${entries.join(',')}}`;
  }
  throw new Error(`Canonical JSON does not support ${typeof value}`);
}

/** Stable JSON serialization with sorted object keys, used for checksums and payload hashes. */
export function canonicalJson(value: unknown): string {
  return stringifyCanonical(value, 0);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function idempotencyKeyFor(callerId: string, idempotencyKey: string): string {
  return `${callerId}\u0000${idempotencyKey}`;
}

/** Hash of the task payload including response schema, tool policy, budget and deadline. */
export function hashTaskPayload(request: TaskRequest | Record<string, unknown>): string {
  const payload: Record<string, unknown> = { ...request };
  delete payload.idempotencyKey;
  return sha256Hex(canonicalJson(payload));
}

export interface IdempotencyEntry {
  taskId: string;
  payloadHash: string;
}

export type IdempotencyCheckResult =
  | { kind: 'new' }
  | { kind: 'replay'; taskId: string; payloadHash: string }
  | { kind: 'conflict'; taskId: string; payloadHash: string };

export interface IdempotencyIndexOptions {
  maxEntries?: number;
}

/** Caller-scoped idempotency lookup rebuilt from and pruned with retained task records. */
export class IdempotencyIndex {
  private readonly entries = new Map<string, IdempotencyEntry>();
  private readonly taskKeys = new Map<string, string>();
  private readonly maxEntries: number;

  constructor(options: IdempotencyIndexOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_IDEMPOTENCY_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('Idempotency index maxEntries must be a positive integer');
    }
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  check(callerId: string, idempotencyKey: string, payloadHash: string): IdempotencyCheckResult {
    const entry = this.entries.get(idempotencyKeyFor(callerId, idempotencyKey));
    if (!entry) return { kind: 'new' };
    if (entry.payloadHash === payloadHash) {
      return { kind: 'replay', taskId: entry.taskId, payloadHash: entry.payloadHash };
    }
    return { kind: 'conflict', taskId: entry.taskId, payloadHash: entry.payloadHash };
  }

  lookup(callerId: string, idempotencyKey: string): IdempotencyEntry | undefined {
    const entry = this.entries.get(idempotencyKeyFor(callerId, idempotencyKey));
    return entry ? { ...entry } : undefined;
  }

  remember(record: Pick<TaskRecord, 'id' | 'callerId' | 'idempotencyKey' | 'payloadHash'>): void {
    this.deleteByTaskId(record.id);
    const key = idempotencyKeyFor(record.callerId, record.idempotencyKey);
    const previous = this.entries.get(key);
    if (previous && previous.taskId !== record.id) this.taskKeys.delete(previous.taskId);
    this.entries.delete(key);
    this.entries.set(key, { taskId: record.id, payloadHash: record.payloadHash });
    this.taskKeys.set(record.id, key);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.taskKeys.delete(oldest.taskId);
    }
  }

  deleteByTaskId(taskId: string): boolean {
    const key = this.taskKeys.get(taskId);
    if (key === undefined) return false;
    this.taskKeys.delete(taskId);
    const entry = this.entries.get(key);
    if (!entry || entry.taskId !== taskId) return false;
    return this.entries.delete(key);
  }

  rebuild(
    records: Iterable<Pick<TaskRecord, 'id' | 'callerId' | 'idempotencyKey' | 'payloadHash'>>,
  ): void {
    this.clear();
    for (const record of records) this.remember(record);
  }

  retain(taskIds: ReadonlySet<string>): number {
    let removed = 0;
    for (const [taskId] of [...this.taskKeys]) {
      if (!taskIds.has(taskId)) {
        if (this.deleteByTaskId(taskId)) removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
    this.taskKeys.clear();
  }
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

function isPermissionStatus(value: unknown): value is PendingPermissionStatus {
  return typeof value === 'string' && (PERMISSION_STATUSES as readonly string[]).includes(value);
}

function isWalKind(value: unknown): value is TaskStoreWalEventKind {
  return typeof value === 'string' && (WAL_EVENT_KINDS as readonly string[]).includes(value);
}

function isTaskRecordPayload(value: unknown): value is TaskRecord {
  if (!isObject(value)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (!isTaskStatus(value.status)) return false;
  if (typeof value.deadlineAt !== 'string') return false;
  if (typeof value.createdAt !== 'string') return false;
  if (typeof value.schemaVersion !== 'number' || !Number.isInteger(value.schemaVersion))
    return false;
  if (
    value.nextAttemptAt !== undefined &&
    value.nextAttemptAt !== null &&
    typeof value.nextAttemptAt !== 'string'
  ) {
    return false;
  }
  return true;
}

function isPermissionRecordPayload(value: unknown): value is PendingPermissionRecord {
  if (!isObject(value)) return false;
  if (!isObject(value.request)) return false;
  if (typeof value.request.id !== 'string' || value.request.id.length === 0) return false;
  if (typeof value.request.taskId !== 'string' || value.request.taskId.length === 0) return false;
  if (!isPermissionStatus(value.status)) return false;
  if (typeof value.updatedAt !== 'string') return false;
  return true;
}

function isPermissionClearPayload(value: unknown): value is PermissionClearPayload {
  if (!isObject(value)) return false;
  const hasTask = typeof value.taskId === 'string' && value.taskId.length > 0;
  const hasRequest = typeof value.requestId === 'string' && value.requestId.length > 0;
  return hasTask || hasRequest;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Append-only task WAL with checksummed records and latest-state replay. The store is derived
 * operational state: corrupt records are quarantined and replay continues; active tasks are never
 * evicted.
 */
export class TaskStore {
  readonly logPath: string;
  readonly llmDir: string;
  readonly quarantineDir: string;
  readonly schemaSnapshotPath: string;
  readonly idempotency: IdempotencyIndex;
  readonly usageLedger: UsageLedger;

  private readonly fs: TaskStoreFs;
  private readonly reporter: TaskStoreErrorReporter;
  private readonly clock: () => number;
  private readonly maxCompleted: number;
  private readonly ttlMs: number;
  private readonly maxPendingPermissions: number;
  private readonly compactionThreshold: number;
  private readonly records = new Map<string, TaskRecord>();
  private readonly permissions = new Map<string, PendingPermissionRecord>();
  private readonly activeChatSessionByTask = new Map<string, string>();
  private readonly activeChatTasksBySession = new Map<string, Set<string>>();
  private usageRetentionGuard: ((taskId: string) => boolean) | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private recordsSinceCompaction = 0;
  private quarantineSequence = 0;
  private loaded = false;
  private pendingSeparator = false;
  private migratedFromLegacy = false;

  constructor(options: TaskStoreOptions) {
    if (!options.dataDir || options.dataDir.trim().length === 0) {
      throw new RangeError('TaskStore dataDir must not be empty');
    }
    this.fs = options.fs ?? nodeTaskStoreFs;
    this.reporter = options.reporter ?? defaultReporter;
    this.clock = options.clock ?? Date.now;
    this.llmDir = join(options.dataDir, 'llm');
    this.logPath = join(this.llmDir, 'tasks.log');
    this.quarantineDir = join(this.llmDir, 'quarantine');
    this.schemaSnapshotPath = join(this.llmDir, 'tasks.log.v1.snapshot');
    this.maxCompleted = this.normalizeRetention(
      options.retention?.maxCompleted ?? DEFAULT_TASK_RETENTION_MAX_COMPLETED,
      MAX_TASK_RETENTION_MAX_COMPLETED,
      'maxCompleted',
      true,
    );
    this.ttlMs = this.normalizeRetention(
      options.retention?.ttlMs ?? DEFAULT_TASK_RETENTION_TTL_MS,
      MAX_TASK_RETENTION_TTL_MS,
      'ttlMs',
      true,
    );
    this.usageLedger = new UsageLedger({
      dataDir: options.dataDir,
      clock: this.clock,
      fs: this.fs,
      ...(options.reporter ? { reporter: options.reporter } : {}),
      snapshotTtlMs: this.ttlMs,
    });
    const maxPending = options.maxPendingPermissions ?? DEFAULT_MAX_PENDING_PERMISSIONS;
    if (!Number.isInteger(maxPending) || maxPending < 1) {
      throw new RangeError('TaskStore maxPendingPermissions must be a positive integer');
    }
    this.maxPendingPermissions = maxPending;
    const threshold = options.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new RangeError('TaskStore compactionThreshold must be a positive integer');
    }
    this.compactionThreshold = threshold;
    this.idempotency = new IdempotencyIndex({ maxEntries: options.idempotencyMaxEntries });
  }

  private normalizeRetention(value: number, max: number, name: string, allowZero: boolean): number {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new RangeError(`TaskStore retention.${name} must be a non-negative integer`);
    }
    if (!allowZero && value === 0) {
      throw new RangeError(`TaskStore retention.${name} must be positive`);
    }
    return Math.min(value, max);
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get recordCount(): number {
    return this.records.size;
  }

  get pendingPermissionCount(): number {
    return this.permissions.size;
  }

  /** True when the current process upgraded a legacy log after snapshotting it. */
  get migrated(): boolean {
    return this.migratedFromLegacy;
  }

  private ensureLoaded(): void {
    if (!this.loaded) {
      throw new Error('TaskStore must be loaded before use');
    }
  }

  private report(error: unknown, context: TaskStoreErrorContext): void {
    this.reporter(error, context);
  }

  async load(): Promise<void> {
    await this.enqueueWrite(() => this.loadStaged());
  }

  private async readLogText(): Promise<string | null> {
    await this.fs.mkdir(this.llmDir, { recursive: true });
    try {
      return await this.fs.readFile(this.logPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return null;
      this.report(error, { operation: 'load', path: this.logPath });
      throw error;
    }
  }

  private async loadStaged(): Promise<void> {
    const text = await this.readLogText();
    const records = new Map<string, TaskRecord>();
    const permissions = new Map<string, PendingPermissionRecord>();
    let pendingSeparator = false;
    let recordsSinceCompaction = 0;
    let migratedFromLegacy = false;

    let sawLegacy = false;
    if (text !== null && text.length > 0) {
      const replayed = await this.replay(text, records, permissions);
      sawLegacy = replayed.sawLegacy;
      pendingSeparator = replayed.pendingSeparator;
      recordsSinceCompaction = replayed.recordsSinceCompaction;
    }

    const usageRecords = [...records.values()];
    const stalePermissionTaskIds = this.collectStalePermissionTaskIds(records, permissions);
    const evictedForUsage = this.evictRetention(this.clock(), records, permissions);

    if (sawLegacy) {
      await this.writeLegacySnapshot(text ?? '');
      this.upgradeLegacyRecords(records);
      await this.rewriteCurrentSnapshot(records, permissions);
      migratedFromLegacy = true;
      pendingSeparator = false;
      recordsSinceCompaction = 0;
    } else if (stalePermissionTaskIds.size > 0) {
      await this.appendRepairLines(stalePermissionTaskIds, pendingSeparator);
      pendingSeparator = false;
      recordsSinceCompaction += stalePermissionTaskIds.size;
    }

    await this.restoreUsageLedger(usageRecords);

    // Swap staged state only after reads, migration and repair all succeeded.
    this.records.clear();
    for (const [taskId, record] of records) this.records.set(taskId, record);
    this.rebuildActiveChatIndex();
    this.permissions.clear();
    for (const [requestId, permission] of permissions) {
      this.permissions.set(requestId, permission);
    }
    this.idempotency.rebuild(this.records.values());
    this.recordsSinceCompaction = recordsSinceCompaction;
    this.pendingSeparator = pendingSeparator;
    this.migratedFromLegacy = migratedFromLegacy;
    this.loaded = true;

    await this.retireUsageKeys(evictedForUsage);
    if (!sawLegacy) await this.pruneSchemaSnapshotIfExpired();

    if (this.recordsSinceCompaction >= this.compactionThreshold) {
      try {
        await this.rewriteLogFile();
        this.recordsSinceCompaction = 0;
        this.pendingSeparator = false;
      } catch (error) {
        this.report(error, { operation: 'compact', path: this.logPath });
      }
    }
  }

  /**
   * Restores durable daily usage accounting and migrates retained usage before admitting calls.
   * A degraded ledger leaves the task store usable while LLM admission fails closed.
   */
  private async restoreUsageLedger(usageRecords: readonly TaskRecord[]): Promise<void> {
    await this.usageLedger.load();
    if (this.usageLedger.isDegraded) return;
    try {
      await this.usageLedger.migrateFromTasks(usageRecords, this.clock());
    } catch (error) {
      if (!(error instanceof UsageLedgerUnavailableError)) throw error;
      // The ledger already reported the failure and is fail-closed for admission.
    }
  }

  private collectStalePermissionTaskIds(
    records: Map<string, TaskRecord>,
    permissions: Map<string, PendingPermissionRecord>,
  ): Set<string> {
    const stale = new Set<string>();
    for (const permission of permissions.values()) {
      const task = records.get(permission.request.taskId);
      if (!task || !isActiveStatus(task.status)) stale.add(permission.request.taskId);
    }
    return stale;
  }

  private async appendRepairLines(taskIds: Iterable<string>, separator: boolean): Promise<void> {
    const lines = [...taskIds].map((taskId) => encodeEnvelope('permission-clear', { taskId }));
    try {
      await this.writeAppendedLines(lines, separator);
    } catch (error) {
      // The failed repair may have left an unterminated tail in the log the old state still owns.
      this.pendingSeparator = true;
      this.report(error, { operation: 'append', path: this.logPath });
      throw error;
    }
  }

  private async replay(
    text: string,
    records: Map<string, TaskRecord>,
    permissions: Map<string, PendingPermissionRecord>,
  ): Promise<{
    sawLegacy: boolean;
    pendingSeparator: boolean;
    recordsSinceCompaction: number;
  }> {
    const lines = text.split('\n');
    const hasTrailingNewline = text.endsWith('\n');
    let sawLegacy = false;
    let pendingSeparator = false;
    let recordsSinceCompaction = 0;
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index] ?? '';
      if (raw.trim().length === 0) continue;
      const isLast = index === lines.length - 1;
      if (isLast && !hasTrailingNewline) {
        // Crash tail: an unterminated line may be a partially written record and is ignored.
        // A newline is inserted before the next append so new records stay separate and parseable.
        pendingSeparator = true;
        break;
      }
      try {
        if (this.applyWalLine(raw, records, permissions)) sawLegacy = true;
        recordsSinceCompaction += 1;
      } catch (error) {
        if (error instanceof UnsupportedTaskStoreSchemaVersionError) {
          this.report(error, { operation: 'load', path: this.logPath, line: index + 1 });
          throw error;
        }
        await this.quarantineLine(raw, index + 1, error);
      }
    }
    return { sawLegacy, pendingSeparator, recordsSinceCompaction };
  }

  private parseWalRecord(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new Error(`Malformed task store record: ${errorMessage(error)}`, { cause: error });
    }
  }

  private applyWalLine(
    raw: string,
    records: Map<string, TaskRecord>,
    permissions: Map<string, PendingPermissionRecord>,
  ): boolean {
    const envelope = this.decodeEnvelope(this.parseWalRecord(raw));
    const legacyEnvelope = envelope.v < TASK_STORE_SCHEMA_VERSION;
    switch (envelope.kind) {
      case 'task': {
        const record = envelope.payload;
        if (!isTaskRecordPayload(record)) throw new Error('Malformed task record payload');
        if (record.schemaVersion > TASK_STORE_SCHEMA_VERSION) {
          throw new UnsupportedTaskStoreSchemaVersionError(
            record.schemaVersion,
            TASK_STORE_SCHEMA_VERSION,
          );
        }
        records.set(record.id, record);
        return legacyEnvelope || record.schemaVersion < TASK_STORE_SCHEMA_VERSION;
      }
      case 'task-remove': {
        if (!isObject(envelope.payload) || typeof envelope.payload.taskId !== 'string') {
          throw new Error('Malformed task-remove payload');
        }
        records.delete(envelope.payload.taskId);
        return legacyEnvelope;
      }
      case 'permission': {
        const record = envelope.payload;
        if (!isPermissionRecordPayload(record)) throw new Error('Malformed permission payload');
        permissions.delete(record.request.id);
        permissions.set(record.request.id, record);
        this.boundPermissionMap(permissions);
        return legacyEnvelope;
      }
      case 'permission-clear': {
        const payload = envelope.payload;
        if (!isPermissionClearPayload(payload))
          throw new Error('Malformed permission-clear payload');
        if (payload.requestId) permissions.delete(payload.requestId);
        if (payload.taskId) this.removePermissionsForTaskInMemory(payload.taskId, permissions);
        return legacyEnvelope;
      }
    }
  }

  private decodeEnvelope(parsed: unknown): WalEnvelope {
    if (!isObject(parsed)) throw new Error('Task store record must be an object');
    const { v, kind, checksum, payload } = parsed;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      throw new Error('Task store record has an invalid schema version');
    }
    if (v > TASK_STORE_SCHEMA_VERSION) {
      throw new UnsupportedTaskStoreSchemaVersionError(v, TASK_STORE_SCHEMA_VERSION);
    }
    if (!isWalKind(kind)) throw new Error('Task store record has an unknown event kind');
    if (typeof checksum !== 'string' || checksum.length === 0) {
      throw new Error('Task store record is missing its checksum');
    }
    const expected = checksumFor(v, kind, payload);
    if (checksum !== expected) throw new Error('Task store record checksum mismatch');
    return { v, kind, checksum, payload };
  }

  private async quarantineLine(raw: string, line: number, error: unknown): Promise<void> {
    this.report(error, { operation: 'load', path: this.logPath, line });
    try {
      await this.fs.mkdir(this.quarantineDir, { recursive: true });
      this.quarantineSequence += 1;
      const stamp = new Date(this.clock()).toISOString().replace(/[:.]/g, '-');
      const quarantinePath = join(
        this.quarantineDir,
        `tasks-${stamp}-${this.quarantineSequence}.log`,
      );
      const handle = await this.fs.open(quarantinePath, 'a');
      try {
        await handle.writeFile(`${raw}\n`, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (quarantineError) {
      this.report(quarantineError, {
        operation: 'quarantine',
        path: this.quarantineDir,
        line,
      });
    }
  }

  get(taskId: string): TaskRecord | undefined {
    return this.records.get(taskId);
  }

  list(): TaskRecord[] {
    return [...this.records.values()];
  }

  /** True while any persisted queued, running or awaiting-permission chat task owns the session. */
  isChatSessionActive(sessionId: string): boolean {
    return (this.activeChatTasksBySession.get(sessionId)?.size ?? 0) > 0;
  }

  private rebuildActiveChatIndex(): void {
    this.activeChatSessionByTask.clear();
    this.activeChatTasksBySession.clear();
    for (const record of this.records.values()) this.indexActiveChatTask(record);
  }

  private indexActiveChatTask(record: TaskRecord): void {
    const sessionId = isActiveStatus(record.status) ? record.request?.chat?.sessionId : undefined;
    if (this.activeChatSessionByTask.get(record.id) === sessionId) return;
    this.unindexActiveChatTask(record.id);
    if (sessionId === undefined) return;
    this.activeChatSessionByTask.set(record.id, sessionId);
    let tasks = this.activeChatTasksBySession.get(sessionId);
    if (!tasks) {
      tasks = new Set();
      this.activeChatTasksBySession.set(sessionId, tasks);
    }
    tasks.add(record.id);
  }

  private unindexActiveChatTask(taskId: string): void {
    const sessionId = this.activeChatSessionByTask.get(taskId);
    if (sessionId === undefined) return;
    this.activeChatSessionByTask.delete(taskId);
    const tasks = this.activeChatTasksBySession.get(sessionId);
    if (!tasks) return;
    tasks.delete(taskId);
    if (tasks.size === 0) this.activeChatTasksBySession.delete(sessionId);
  }

  listPermissionRecords(): PendingPermissionRecord[] {
    return [...this.permissions.values()];
  }

  listPendingPermissions(): PermissionRequest[] {
    const result: PermissionRequest[] = [];
    for (const record of this.permissions.values()) {
      if (record.status === 'pending') result.push(record.request);
    }
    return result;
  }

  getPendingPermission(requestId: string): PendingPermissionRecord | undefined {
    const record = this.permissions.get(requestId);
    return record ? clonePermissionRecord(record) : undefined;
  }

  checkIdempotency(
    callerId: string,
    idempotencyKey: string,
    payloadHash: string,
  ): IdempotencyCheckResult {
    return this.idempotency.check(callerId, idempotencyKey, payloadHash);
  }

  async save(record: TaskRecord): Promise<void> {
    this.ensureLoaded();
    const storedRecord: TaskRecord =
      record.schemaVersion === TASK_STORE_SCHEMA_VERSION
        ? record
        : { ...record, schemaVersion: TASK_STORE_SCHEMA_VERSION };
    const line = encodeEnvelope('task', storedRecord);
    await this.enqueueWrite(async () => {
      const evicted = this.retentionEvictions(
        this.recordsWithCandidate(storedRecord),
        this.clock(),
      );
      const clearPermissions =
        !isActiveStatus(storedRecord.status) && this.hasPermissionsForTask(storedRecord.id);
      const lines = [line];
      for (const taskId of evicted) {
        lines.push(encodeEnvelope('task-remove', { taskId }));
      }
      if (clearPermissions) {
        lines.push(encodeEnvelope('permission-clear', { taskId: storedRecord.id }));
      }
      await this.appendLines(lines);
      this.records.set(storedRecord.id, storedRecord);
      for (const taskId of evicted) {
        this.records.delete(taskId);
        this.unindexActiveChatTask(taskId);
        this.idempotency.deleteByTaskId(taskId);
        this.removePermissionsForTaskInMemory(taskId);
      }
      this.indexActiveChatTask(storedRecord);
      // Remember only a retained record: a candidate evicted by its own save must not erase
      // the idempotency key of an older retained task, including one with the same key.
      if (this.records.get(storedRecord.id) === storedRecord) {
        this.idempotency.remember(storedRecord);
      }
      this.pruneOrphanPermissions(this.records, this.permissions);
      this.recordsSinceCompaction += 1 + evicted.length + (clearPermissions ? 1 : 0);
      await this.retireUsageKeys(evicted);
    });

    await this.maybeCompact();
  }

  async remove(taskId: string): Promise<boolean> {
    this.ensureLoaded();
    const existing = this.records.get(taskId);
    if (!existing) return false;
    await this.enqueueWrite(async () => {
      const clearPermissions = this.hasPermissionsForTask(taskId);
      const lines = [encodeEnvelope('task-remove', { taskId })];
      if (clearPermissions) {
        lines.push(encodeEnvelope('permission-clear', { taskId }));
      }
      await this.appendLines(lines);
      this.records.delete(taskId);
      this.unindexActiveChatTask(taskId);
      this.idempotency.deleteByTaskId(taskId);
      this.removePermissionsForTaskInMemory(taskId);
      this.recordsSinceCompaction += 1 + (clearPermissions ? 1 : 0);
      await this.retireUsageKeys([taskId]);
    });
    return true;
  }

  async putPermission(request: PermissionRequest): Promise<void> {
    this.ensureLoaded();
    const record: PendingPermissionRecord = {
      request,
      status: 'pending',
      updatedAt: new Date(this.clock()).toISOString(),
    };
    const line = encodeEnvelope('permission', record);
    await this.enqueueWrite(async () => {
      await this.appendLines([line]);
      this.permissions.delete(request.id);
      this.permissions.set(request.id, record);
      this.boundPermissionMap();
      this.recordsSinceCompaction += 1;
    });
  }

  async resolvePermission(resolution: PermissionResolution): Promise<boolean> {
    this.ensureLoaded();
    const existing = this.permissions.get(resolution.requestId);
    if (!existing) return false;
    const updated: PendingPermissionRecord = {
      ...existing,
      status: 'resolved',
      resolution,
      updatedAt: resolution.resolvedAt,
    };
    const line = encodeEnvelope('permission', updated);
    await this.enqueueWrite(async () => {
      await this.appendLines([line]);
      this.permissions.set(updated.request.id, updated);
      this.recordsSinceCompaction += 1;
    });
    return true;
  }

  async expirePermission(requestId: string, expiredAt?: string): Promise<boolean> {
    this.ensureLoaded();
    const existing = this.permissions.get(requestId);
    if (!existing || existing.status !== 'pending') return false;
    const updated: PendingPermissionRecord = {
      ...existing,
      status: 'expired',
      updatedAt: expiredAt ?? new Date(this.clock()).toISOString(),
    };
    const line = encodeEnvelope('permission', updated);
    await this.enqueueWrite(async () => {
      await this.appendLines([line]);
      this.permissions.set(updated.request.id, updated);
      this.recordsSinceCompaction += 1;
    });
    return true;
  }

  async clearPermissionsForTask(taskId: string): Promise<number> {
    this.ensureLoaded();
    let removed = 0;
    await this.enqueueWrite(async () => {
      removed = this.countPermissionsForTask(taskId);
      if (removed === 0) return;
      await this.appendLines([encodeEnvelope('permission-clear', { taskId })]);
      this.removePermissionsForTaskInMemory(taskId);
      this.recordsSinceCompaction += 1;
    });
    return removed;
  }

  /** Re-reads durable state from disk; used to reconcile ambiguous writes after degradation. */
  async reload(): Promise<void> {
    await this.load();
  }

  /**
   * Restores the pre-migration snapshot taken before a legacy schema upgrade. Intended for an
   * explicit rollback to the prior daemon; callers should stop the current daemon first.
   * By default the store is left unloaded so the restored legacy log is not re-migrated.
   */
  async restoreSchemaSnapshot(options: { reload?: boolean } = {}): Promise<boolean> {
    let restoredTasks = false;
    await this.enqueueWrite(async () => {
      let snapshot: string;
      try {
        snapshot = await this.fs.readFile(this.schemaSnapshotPath, 'utf8');
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) return;
        this.report(error, { operation: 'snapshot', path: this.schemaSnapshotPath });
        throw error;
      }
      await this.writeAtomic(this.logPath, snapshot);
      this.records.clear();
      this.activeChatSessionByTask.clear();
      this.activeChatTasksBySession.clear();
      this.permissions.clear();
      this.idempotency.clear();
      this.pendingSeparator = false;
      this.recordsSinceCompaction = 0;
      this.migratedFromLegacy = false;
      this.loaded = false;
      try {
        await this.fs.unlink(this.schemaSnapshotPath);
      } catch (error) {
        if (!isErrnoCode(error, 'ENOENT')) {
          this.report(error, { operation: 'snapshot', path: this.schemaSnapshotPath });
        }
      }
      restoredTasks = true;
    });
    let restoredLedger: boolean;
    try {
      restoredLedger = await this.usageLedger.restoreMigrationSnapshot();
    } catch (error) {
      this.report(error, {
        operation: 'usage-snapshot',
        path: this.usageLedger.migrationSnapshotPath,
      });
      throw error;
    }
    if (restoredLedger) this.loaded = false;
    const restored = restoredTasks || restoredLedger;
    if (restored && options.reload === true) await this.load();
    return restored;
  }

  async flush(): Promise<void> {
    this.ensureLoaded();
    await this.writeChain;
    try {
      const handle = await this.fs.open(this.logPath, 'a');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.report(error, { operation: 'flush', path: this.logPath });
      throw error;
    }
  }

  /** Rewrites the WAL to a compact snapshot via temp file, fsync and atomic rename. */
  async compact(): Promise<void> {
    this.ensureLoaded();
    await this.enqueueWrite(async () => {
      try {
        await this.rewriteLogFile();
        this.recordsSinceCompaction = 0;
        this.pendingSeparator = false;
      } catch (error) {
        this.report(error, { operation: 'compact', path: this.logPath });
        throw error;
      }
    });
  }

  private async writeLegacySnapshot(text: string): Promise<void> {
    try {
      await this.writeAtomic(this.schemaSnapshotPath, text);
    } catch (error) {
      this.report(error, { operation: 'snapshot', path: this.schemaSnapshotPath });
      throw error;
    }
  }

  private async pruneSchemaSnapshotIfExpired(): Promise<void> {
    if (!this.fs.stat) return;
    let mtimeMs: number;
    try {
      ({ mtimeMs } = await this.fs.stat(this.schemaSnapshotPath));
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return;
      this.report(error, { operation: 'snapshot', path: this.schemaSnapshotPath });
      return;
    }
    if (this.clock() - mtimeMs < this.ttlMs) return;
    try {
      await this.fs.unlink(this.schemaSnapshotPath);
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        this.report(error, { operation: 'snapshot', path: this.schemaSnapshotPath });
      }
    }
  }

  private upgradeLegacyRecords(records: Map<string, TaskRecord>): void {
    for (const [taskId, record] of records) {
      if (record.schemaVersion >= TASK_STORE_SCHEMA_VERSION) continue;
      records.set(taskId, { ...record, schemaVersion: TASK_STORE_SCHEMA_VERSION });
    }
  }

  private async rewriteCurrentSnapshot(
    records: Map<string, TaskRecord>,
    permissions: Map<string, PendingPermissionRecord>,
  ): Promise<void> {
    try {
      await this.rewriteLogFile(records, permissions);
    } catch (error) {
      this.report(error, { operation: 'migrate', path: this.logPath });
      throw error;
    }
  }

  private async rewriteLogFile(
    records: Map<string, TaskRecord> = this.records,
    permissions: Map<string, PendingPermissionRecord> = this.permissions,
  ): Promise<void> {
    const lines: string[] = [];
    for (const record of records.values()) {
      lines.push(encodeEnvelope('task', record));
    }
    for (const permission of permissions.values()) {
      lines.push(encodeEnvelope('permission', permission));
    }
    const content = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    await this.writeAtomic(this.logPath, content);
  }

  private async writeAtomic(path: string, content: string): Promise<void> {
    const tempPath = `${path}.tmp`;
    try {
      const handle = await this.fs.open(tempPath, 'w');
      try {
        await handle.writeFile(content, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.fs.rename(tempPath, path);
    } catch (error) {
      try {
        await this.fs.unlink(tempPath);
      } catch (cleanupError) {
        if (!isErrnoCode(cleanupError, 'ENOENT')) {
          this.report(cleanupError, { operation: 'compact', path: tempPath });
        }
      }
      throw error;
    }
  }

  /** Evicts completed tasks beyond retention caps/TTL; active tasks are never evicted. */
  pruneRetention(nowMs = this.clock()): string[] {
    this.ensureLoaded();
    const evicted = this.evictRetention(nowMs, this.records, this.permissions, this.idempotency);
    if (evicted.length > 0) void this.retireUsageKeys(evicted);
    return evicted;
  }

  /**
   * Registers a guard for tasks whose usage settlements may still replay (e.g. pending recovery
   * entries). Guarded tasks keep their ledger dedup keys even after eviction.
   */
  setUsageRetentionGuard(guard: ((taskId: string) => boolean) | null): void {
    this.usageRetentionGuard = guard;
  }

  /** Retires dedup keys for tasks no longer retained once guarded settlements have drained. */
  async retireMissingUsageKeys(): Promise<void> {
    this.ensureLoaded();
    const missing = this.usageLedger
      .taskIdsWithKeys()
      .filter((taskId) => !this.records.has(taskId));
    await this.retireUsageKeys(missing);
  }

  /** Retires ledger dedup keys for tasks that can no longer replay; failures are non-fatal. */
  private async retireUsageKeys(taskIds: Iterable<string>): Promise<void> {
    for (const taskId of taskIds) {
      if (this.usageRetentionGuard?.(taskId) === true) continue;
      if (!this.usageLedger.hasTaskKeys(taskId)) continue;
      try {
        await this.usageLedger.retireTaskKeys(taskId);
      } catch (error) {
        this.report(error, { operation: 'usage-retire', taskId });
      }
    }
  }

  private async maybeCompact(): Promise<void> {
    if (this.recordsSinceCompaction < this.compactionThreshold) return;
    try {
      await this.compact();
    } catch {
      // compact() already reported the failure; the WAL remains usable.
    }
  }

  private *recordsWithCandidate(candidate: TaskRecord): Generator<TaskRecord> {
    let replaced = false;
    for (const record of this.records.values()) {
      if (record.id === candidate.id) {
        replaced = true;
        yield candidate;
      } else {
        yield record;
      }
    }
    if (!replaced) yield candidate;
  }

  private retentionEvictions(records: Iterable<TaskRecord>, nowMs: number): string[] {
    const completed: TaskRecord[] = [];
    for (const record of records) {
      if (!isActiveStatus(record.status)) completed.push(record);
    }
    completed.sort((left, right) => {
      const leftAt = parseTimestampMs(left.finishedAt) ?? parseTimestampMs(left.createdAt) ?? 0;
      const rightAt = parseTimestampMs(right.finishedAt) ?? parseTimestampMs(right.createdAt) ?? 0;
      return leftAt - rightAt;
    });

    const evicted: string[] = [];
    const ttlCutoff = nowMs - this.ttlMs;
    const survivors: TaskRecord[] = [];
    for (const record of completed) {
      const completedAt = parseTimestampMs(record.finishedAt) ?? parseTimestampMs(record.createdAt);
      if (completedAt !== null && completedAt < ttlCutoff) {
        evicted.push(record.id);
      } else {
        survivors.push(record);
      }
    }
    const excess = Math.max(0, survivors.length - this.maxCompleted);
    for (let index = 0; index < excess; index += 1) {
      const record = survivors[index];
      if (record) evicted.push(record.id);
    }
    return evicted;
  }

  private evictRetention(
    nowMs: number,
    records: Map<string, TaskRecord>,
    permissions: Map<string, PendingPermissionRecord>,
    idempotency?: IdempotencyIndex,
  ): string[] {
    const evicted = this.retentionEvictions(records.values(), nowMs);
    for (const taskId of evicted) {
      records.delete(taskId);
      idempotency?.deleteByTaskId(taskId);
      this.removePermissionsForTaskInMemory(taskId, permissions);
    }

    this.pruneOrphanPermissions(records, permissions);
    idempotency?.retain(new Set(records.keys()));
    return evicted;
  }

  private pruneOrphanPermissions(
    records: Map<string, TaskRecord>,
    permissions: Map<string, PendingPermissionRecord>,
  ): void {
    // Orphaned permission records and permissions of terminal tasks are pruned as well.
    for (const [requestId, permission] of [...permissions]) {
      const task = records.get(permission.request.taskId);
      if (!task || !isActiveStatus(task.status)) permissions.delete(requestId);
    }
  }

  private countPermissionsForTask(taskId: string): number {
    let count = 0;
    for (const permission of this.permissions.values()) {
      if (permission.request.taskId === taskId) count += 1;
    }
    return count;
  }

  private hasPermissionsForTask(taskId: string): boolean {
    for (const permission of this.permissions.values()) {
      if (permission.request.taskId === taskId) return true;
    }
    return false;
  }

  private removePermissionsForTaskInMemory(
    taskId: string,
    permissions: Map<string, PendingPermissionRecord> = this.permissions,
  ): number {
    let removed = 0;
    for (const [requestId, permission] of [...permissions]) {
      if (permission.request.taskId === taskId) {
        permissions.delete(requestId);
        removed += 1;
      }
    }
    return removed;
  }

  private boundPermissionMap(
    permissions: Map<string, PendingPermissionRecord> = this.permissions,
  ): void {
    if (permissions.size <= this.maxPendingPermissions) return;
    const candidates = [...permissions.values()].sort((left, right) => {
      const leftPending = left.status === 'pending' ? 1 : 0;
      const rightPending = right.status === 'pending' ? 1 : 0;
      return leftPending - rightPending;
    });
    for (const candidate of candidates) {
      if (permissions.size <= this.maxPendingPermissions) break;
      permissions.delete(candidate.request.id);
    }
  }

  private async writeAppendedLines(lines: string[], separator: boolean): Promise<void> {
    const handle = await this.fs.open(this.logPath, 'a');
    try {
      await handle.writeFile(`${separator ? '\n' : ''}${lines.join('\n')}\n`, 'utf8');
      // Confirmed transitions require the bytes to survive a crash, not just reach the cache.
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async appendLines(lines: string[]): Promise<void> {
    try {
      await this.writeAppendedLines(lines, this.pendingSeparator);
      this.pendingSeparator = false;
    } catch (error) {
      // A partial write may have left an unterminated tail; separate the next append from it.
      this.pendingSeparator = true;
      this.report(error, { operation: 'append', path: this.logPath });
      throw error;
    }
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeChain.then(operation, operation);
    this.writeChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function encodeEnvelope(kind: TaskStoreWalEventKind, payload: unknown): string {
  const checksum = checksumFor(TASK_STORE_SCHEMA_VERSION, kind, payload);
  return JSON.stringify({
    v: TASK_STORE_SCHEMA_VERSION,
    kind,
    checksum,
    payload,
  });
}

function checksumFor(version: number, kind: TaskStoreWalEventKind, payload: unknown): string {
  return sha256Hex(canonicalJson({ v: version, kind, payload }));
}

function isActiveStatus(status: TaskStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

function clonePermissionRecord(record: PendingPermissionRecord): PendingPermissionRecord {
  return {
    request: record.request,
    status: record.status,
    ...(record.resolution ? { resolution: record.resolution } : {}),
    updatedAt: record.updatedAt,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
