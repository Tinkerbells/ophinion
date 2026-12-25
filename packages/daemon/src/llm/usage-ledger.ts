// Durable daily usage ledger: append-only checksummed WAL of incremental provider-call deltas
// keyed by task, attempt and call. Daily totals survive task retention pruning; settlement is
// replay-safe, serialized, and fails closed when persistence becomes uncertain.

import { join } from 'node:path';
import type { TaskRecord, TaskUsage } from '@ophinion/protocol/llm/descriptor';
import {
  canonicalJson,
  nodeTaskStoreFs,
  sha256Hex,
  type TaskStoreErrorContext,
  type TaskStoreErrorReporter,
  type TaskStoreFs,
} from './task-store.js';
import { localDayKey } from './usage.js';

export const USAGE_LEDGER_SCHEMA_VERSION = 1;
export const USAGE_OUTBOX_SCHEMA_VERSION = 1;
export const DEFAULT_USAGE_COMPACTION_THRESHOLD = 10_000;
export const DEFAULT_USAGE_SNAPSHOT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const LEDGER_KINDS = ['delta', 'period', 'seen', 'retire', 'meta'] as const;
type LedgerWalKind = (typeof LEDGER_KINDS)[number];

const ACTIVE_TASK_STATUSES: Readonly<Record<string, true>> = {
  queued: true,
  running: true,
  awaiting_permission: true,
};

const MIGRATION_CALL = 'migration';
const PERIOD_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export type UsageDeltaUsage = Pick<
  TaskUsage,
  'inputTokens' | 'outputTokens' | 'totalTokens' | 'costUsd' | 'costKnown'
>;

export interface UsageDeltaInput {
  taskId: string;
  attempt: number;
  call: string;
  usage: UsageDeltaUsage;
  nowMs?: number;
}

export interface UsageSettlementResult {
  applied: boolean;
  duplicate: boolean;
  key: string;
  periodKey: string;
  knownSpendUsd: number;
  unknownCostCalls: number;
  incomplete: boolean;
}

export interface UsagePeriodTotals {
  periodKey: string;
  knownSpendUsd: number;
  unknownCostCalls: number;
  incomplete: boolean;
}

export interface UsagePeriodSnapshot extends UsagePeriodTotals {
  degraded: boolean;
  corrupt: boolean;
}

export interface UsageLedgerOptions {
  dataDir: string;
  clock?: () => number;
  fs?: TaskStoreFs;
  reporter?: TaskStoreErrorReporter;
  compactionThreshold?: number;
  snapshotTtlMs?: number;
}

export interface UsageLedgerRestoreOptions {
  reload?: boolean;
}

export class UnsupportedUsageLedgerSchemaVersionError extends Error {
  constructor(
    readonly foundVersion: number,
    readonly supportedVersion: number,
  ) {
    super(
      `Usage ledger schema version ${foundVersion} is newer than supported ${supportedVersion}`,
    );
    this.name = 'UnsupportedUsageLedgerSchemaVersionError';
  }
}

export type UsageLedgerUnavailableReason =
  'not_loaded' | 'degraded' | 'corrupt' | 'schema' | 'persistence';

export class UsageLedgerUnavailableError extends Error {
  readonly code = 'usage_ledger_unavailable';

  constructor(
    readonly reason: UsageLedgerUnavailableReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'UsageLedgerUnavailableError';
  }
}

interface LedgerEnvelope {
  v: number;
  kind: LedgerWalKind;
  checksum: string;
  payload: unknown;
}

interface UsageDeltaPayload {
  key: string;
  taskId: string;
  attempt: number;
  call: string;
  periodKey: string;
  costUsd: number | null;
  costKnown: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  recordedAt: string;
}

interface UsagePeriodPayload {
  periodKey: string;
  knownSpendUsd: number;
  unknownCostCalls: number;
  incomplete: boolean;
}

interface UsageSeenPayload {
  key: string;
  taskId: string;
  periodKey: string;
}

interface UsageRetirePayload {
  taskId: string;
}

interface UsageMetaPayload {
  migrated: boolean;
  seededAt: string;
  incompletePeriods: string[];
}

interface UsageOutboxEntry {
  v: number;
  key: string;
  taskId: string;
  attempt: number;
  call: string;
  periodKey: string;
  costUsd: number | null;
  costKnown: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  recordedAt: string;
  nowMs: number;
}

interface PeriodState {
  knownSpendUsd: number;
  unknownCostCalls: number;
  incomplete: boolean;
}

interface SettledEntry {
  taskId: string;
  periodKey: string;
}

interface LedgerState {
  periods: Map<string, PeriodState>;
  settled: Map<string, SettledEntry>;
  taskKeys: Map<string, Set<string>>;
}

interface ReplayAccumulator {
  state: LedgerState;
  migrated: boolean;
  seededAt: string | null;
  sawIncrementalRecords: boolean;
  sawMigrationSeed: boolean;
}

interface MigrationPlan {
  deltas: UsageDeltaPayload[];
  incompletePeriods: string[];
}

class UsageLedgerCorruptionError extends Error {
  constructor(
    readonly line: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'UsageLedgerCorruptionError';
  }
}

const defaultReporter: TaskStoreErrorReporter = (error, context) => {
  console.error('[usage-ledger]', context.operation, context.path ?? '', error);
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return isObject(error) && error.code === code;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeTokenCount(value: unknown): number | null {
  return isFiniteNonNegative(value) ? Math.round(value) : null;
}

function normalizeUsageDelta(usage: UsageDeltaUsage): {
  costUsd: number | null;
  costKnown: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
} {
  const knownCostUsd =
    usage.costKnown === true && isFiniteNonNegative(usage.costUsd) ? usage.costUsd : null;
  return {
    costUsd: knownCostUsd,
    costKnown: knownCostUsd !== null,
    inputTokens: normalizeTokenCount(usage.inputTokens),
    outputTokens: normalizeTokenCount(usage.outputTokens),
    totalTokens: normalizeTokenCount(usage.totalTokens),
  };
}

export function usageDeltaKey(taskId: string, attempt: number, call: string): string {
  return `${taskId}\u0000${attempt}\u0000${call}`;
}

function createState(): LedgerState {
  return {
    periods: new Map(),
    settled: new Map(),
    taskKeys: new Map(),
  };
}

function emptyPeriod(): PeriodState {
  return { knownSpendUsd: 0, unknownCostCalls: 0, incomplete: false };
}

function ensurePeriod(state: LedgerState, periodKey: string): PeriodState {
  let period = state.periods.get(periodKey);
  if (!period) {
    period = emptyPeriod();
    state.periods.set(periodKey, period);
  }
  return period;
}

function readPeriod(state: LedgerState, periodKey: string): PeriodState {
  const period = state.periods.get(periodKey);
  return period ? { ...period } : emptyPeriod();
}

function rememberSettled(state: LedgerState, key: string, taskId: string, periodKey: string): void {
  state.settled.set(key, { taskId, periodKey });
  let keys = state.taskKeys.get(taskId);
  if (!keys) {
    keys = new Set();
    state.taskKeys.set(taskId, keys);
  }
  keys.add(key);
}

function forgetTaskKeys(state: LedgerState, taskId: string): void {
  const keys = state.taskKeys.get(taskId);
  if (!keys) return;
  for (const key of keys) state.settled.delete(key);
  state.taskKeys.delete(taskId);
}

function dropPeriodKeys(state: LedgerState, periodKey: string): void {
  for (const [key, entry] of [...state.settled]) {
    if (entry.periodKey !== periodKey) continue;
    state.settled.delete(key);
    const keys = state.taskKeys.get(entry.taskId);
    if (!keys) continue;
    keys.delete(key);
    if (keys.size === 0) state.taskKeys.delete(entry.taskId);
  }
}

function applyDelta(state: LedgerState, payload: UsageDeltaPayload): boolean {
  if (state.settled.has(payload.key)) return false;
  const period = ensurePeriod(state, payload.periodKey);
  if (payload.costKnown && payload.costUsd !== null) period.knownSpendUsd += payload.costUsd;
  else period.unknownCostCalls += 1;
  rememberSettled(state, payload.key, payload.taskId, payload.periodKey);
  return true;
}

function applyPeriodSnapshot(state: LedgerState, payload: UsagePeriodPayload): void {
  dropPeriodKeys(state, payload.periodKey);
  state.periods.set(payload.periodKey, {
    knownSpendUsd: payload.knownSpendUsd,
    unknownCostCalls: payload.unknownCostCalls,
    incomplete: payload.incomplete,
  });
}

function applyMeta(state: LedgerState, payload: UsageMetaPayload): void {
  for (const periodKey of payload.incompletePeriods) {
    ensurePeriod(state, periodKey).incomplete = true;
  }
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isLedgerKind(value: unknown): value is LedgerWalKind {
  return typeof value === 'string' && (LEDGER_KINDS as readonly string[]).includes(value);
}

function isPeriodKey(value: unknown): value is string {
  return typeof value === 'string' && PERIOD_KEY_PATTERN.test(value);
}

function parseDeltaPayload(value: unknown): UsageDeltaPayload {
  if (!isObject(value)) throw new Error('Malformed usage delta payload');
  const { key, taskId, attempt, call, periodKey, costUsd, costKnown, recordedAt } = value;
  if (typeof key !== 'string' || key.length === 0) throw new Error('Usage delta key is invalid');
  if (typeof taskId !== 'string' || taskId.length === 0)
    throw new Error('Usage delta taskId is invalid');
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0) {
    throw new Error('Usage delta attempt is invalid');
  }
  if (typeof call !== 'string' || call.length === 0) throw new Error('Usage delta call is invalid');
  if (!isPeriodKey(periodKey)) throw new Error('Usage delta periodKey is invalid');
  if (typeof costKnown !== 'boolean') throw new Error('Usage delta costKnown is invalid');
  if (costKnown ? !isFiniteNonNegative(costUsd) : costUsd !== null) {
    throw new Error('Usage delta cost is invalid');
  }
  if (typeof recordedAt !== 'string' || recordedAt.length === 0) {
    throw new Error('Usage delta recordedAt is invalid');
  }
  return {
    key,
    taskId,
    attempt,
    call,
    periodKey,
    costUsd: costKnown ? (costUsd as number) : null,
    costKnown,
    inputTokens: normalizeTokenCount(value.inputTokens),
    outputTokens: normalizeTokenCount(value.outputTokens),
    totalTokens: normalizeTokenCount(value.totalTokens),
    recordedAt,
  };
}

function parsePeriodPayload(value: unknown): UsagePeriodPayload {
  if (!isObject(value)) throw new Error('Malformed usage period payload');
  const { periodKey, knownSpendUsd, unknownCostCalls, incomplete } = value;
  if (!isPeriodKey(periodKey)) throw new Error('Usage period key is invalid');
  if (!isFiniteNonNegative(knownSpendUsd)) throw new Error('Usage period spend is invalid');
  if (
    typeof unknownCostCalls !== 'number' ||
    !Number.isInteger(unknownCostCalls) ||
    unknownCostCalls < 0
  ) {
    throw new Error('Usage period unknown count is invalid');
  }
  if (typeof incomplete !== 'boolean') throw new Error('Usage period incomplete flag is invalid');
  return { periodKey, knownSpendUsd, unknownCostCalls, incomplete };
}

function parseSeenPayload(value: unknown): UsageSeenPayload {
  if (!isObject(value)) throw new Error('Malformed usage seen payload');
  const { key, taskId, periodKey } = value;
  if (typeof key !== 'string' || key.length === 0) throw new Error('Usage seen key is invalid');
  if (typeof taskId !== 'string' || taskId.length === 0)
    throw new Error('Usage seen taskId is invalid');
  if (!isPeriodKey(periodKey)) throw new Error('Usage seen periodKey is invalid');
  return { key, taskId, periodKey };
}

function parseRetirePayload(value: unknown): UsageRetirePayload {
  if (!isObject(value) || typeof value.taskId !== 'string' || value.taskId.length === 0) {
    throw new Error('Malformed usage retire payload');
  }
  return { taskId: value.taskId };
}

function parseOutboxEntry(raw: string): { payload: UsageDeltaPayload; nowMs: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Malformed usage outbox entry: ${message}`, { cause: error });
  }
  if (!isObject(parsed)) throw new Error('Usage outbox entry must be an object');
  if (parsed.v !== USAGE_OUTBOX_SCHEMA_VERSION) {
    throw new Error(`Unsupported usage outbox schema version ${String(parsed.v)}`);
  }
  if (!isFiniteNonNegative(parsed.nowMs)) throw new Error('Usage outbox nowMs is invalid');
  const nowMs = parsed.nowMs;
  const payload = parseDeltaPayload({
    key: parsed.key,
    taskId: parsed.taskId,
    attempt: parsed.attempt,
    call: parsed.call,
    periodKey: parsed.periodKey,
    costUsd: parsed.costUsd,
    costKnown: parsed.costKnown,
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    totalTokens: parsed.totalTokens,
    recordedAt: parsed.recordedAt,
  });
  if (payload.periodKey !== localDayKey(nowMs)) {
    throw new Error('Usage outbox period does not match nowMs');
  }
  return { payload, nowMs };
}

function outboxFileNameFor(key: string): string {
  return `${sha256Hex(key)}.json`;
}

function parseMetaPayload(value: unknown): UsageMetaPayload {
  if (!isObject(value)) throw new Error('Malformed usage meta payload');
  const { migrated, seededAt, incompletePeriods } = value;
  if (typeof migrated !== 'boolean') throw new Error('Usage meta migrated flag is invalid');
  if (typeof seededAt !== 'string' || seededAt.length === 0) {
    throw new Error('Usage meta seededAt is invalid');
  }
  if (
    !Array.isArray(incompletePeriods) ||
    !incompletePeriods.every((entry) => isPeriodKey(entry))
  ) {
    throw new Error('Usage meta incomplete periods are invalid');
  }
  return { migrated, seededAt, incompletePeriods: incompletePeriods as string[] };
}

function encodeEnvelope(kind: LedgerWalKind, payload: unknown): string {
  const checksum = checksumFor(USAGE_LEDGER_SCHEMA_VERSION, kind, payload);
  return JSON.stringify({ v: USAGE_LEDGER_SCHEMA_VERSION, kind, checksum, payload });
}

function checksumFor(version: number, kind: LedgerWalKind, payload: unknown): string {
  return sha256Hex(canonicalJson({ v: version, kind, payload }));
}

/**
 * Durable daily usage ledger. Settlement writes an incremental delta keyed by task, attempt and
 * call before updating memory; duplicates are ignored. All writes are serialized; admission waits
 * for queued writes and fails closed while persistence is uncertain.
 */
export class UsageLedger {
  readonly llmDir: string;
  readonly logPath: string;
  readonly outboxDir: string;
  readonly migrationSnapshotPath: string;

  private readonly fs: TaskStoreFs;
  private readonly reporter: TaskStoreErrorReporter;
  private readonly clock: () => number;
  private readonly compactionThreshold: number;
  private readonly snapshotTtlMs: number;
  private state: LedgerState = createState();
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private degraded = false;
  private corrupt = false;
  private degradedReason: string | null = null;
  private pendingSeparator = false;
  private recordsSinceCompaction = 0;
  private outboxPendingFiles = new Set<string>();
  private outboxTempSequence = 0;
  private migrated = false;
  private migrationIncomplete = false;
  private migrationFinalized = false;
  private seededAt: string | null = null;
  private sawIncrementalRecords = false;
  private sawMigrationSeed = false;

  constructor(options: UsageLedgerOptions) {
    if (!options.dataDir || options.dataDir.trim().length === 0) {
      throw new RangeError('UsageLedger dataDir must not be empty');
    }
    this.fs = options.fs ?? nodeTaskStoreFs;
    this.reporter = options.reporter ?? defaultReporter;
    this.clock = options.clock ?? Date.now;
    this.llmDir = join(options.dataDir, 'llm');
    this.logPath = join(this.llmDir, 'usage.log');
    this.outboxDir = join(this.llmDir, 'usage-outbox');
    this.migrationSnapshotPath = join(this.llmDir, 'usage.log.v1.snapshot');
    const threshold = options.compactionThreshold ?? DEFAULT_USAGE_COMPACTION_THRESHOLD;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new RangeError('UsageLedger compactionThreshold must be a positive integer');
    }
    this.compactionThreshold = threshold;
    const ttl = options.snapshotTtlMs ?? DEFAULT_USAGE_SNAPSHOT_TTL_MS;
    if (!Number.isFinite(ttl) || !Number.isInteger(ttl) || ttl < 0) {
      throw new RangeError('UsageLedger snapshotTtlMs must be a non-negative integer');
    }
    this.snapshotTtlMs = ttl;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get isDegraded(): boolean {
    return this.degraded;
  }

  get isCorrupt(): boolean {
    return this.corrupt;
  }

  get isMigrationIncomplete(): boolean {
    return this.migrationIncomplete;
  }

  get degradedMessage(): string | null {
    return this.degradedReason;
  }

  get migratedFromTasks(): boolean {
    return this.migrated;
  }

  get settledKeyCount(): number {
    return this.state.settled.size;
  }

  hasTaskKeys(taskId: string): boolean {
    return this.state.taskKeys.has(taskId);
  }

  /** Task ids that still own deduplication keys in the ledger. */
  taskIdsWithKeys(): string[] {
    return [...this.state.taskKeys.keys()];
  }

  /** Alias for the durable outbox directory: `<dataDir>/llm/usage-outbox`. */
  get usageOutboxDir(): string {
    return this.outboxDir;
  }

  get pendingOutboxCount(): number {
    return this.outboxPendingFiles.size;
  }

  get hasPendingOutbox(): boolean {
    return this.outboxPendingFiles.size > 0;
  }

  /** True when a filesystem path targets the durable usage outbox directory. */
  isOutboxPath(path: string): boolean {
    return path === this.outboxDir || path.startsWith(`${this.outboxDir}/`);
  }

  /** Exact durable outbox path for one settlement identity. */
  outboxPathFor(taskId: string, attempt: number, call: string): string {
    return join(this.outboxDir, outboxFileNameFor(usageDeltaKey(taskId, attempt, call)));
  }

  private report(error: unknown, context: TaskStoreErrorContext): void {
    this.reporter(error, context);
  }

  private requireLoaded(): void {
    if (!this.loaded) {
      throw new UsageLedgerUnavailableError('not_loaded', 'Usage ledger must be loaded before use');
    }
  }

  private requireNotDegraded(): void {
    if (!this.degraded) return;
    const reason = this.corrupt ? 'corrupt' : 'degraded';
    throw new UsageLedgerUnavailableError(
      reason,
      this.degradedReason
        ? `Usage ledger is unavailable: ${this.degradedReason}`
        : 'Usage ledger is unavailable',
    );
  }

  /** Admission and settlement stay closed until an interrupted migration completes. */
  private requireReady(): void {
    this.requireNotDegraded();
    if (!this.migrationIncomplete) return;
    throw new UsageLedgerUnavailableError(
      'degraded',
      'Usage ledger migration is incomplete; complete migration before use',
    );
  }

  private failClosed(error: unknown, operation: TaskStoreErrorContext['operation']): void {
    this.degraded = true;
    this.degradedReason = error instanceof Error ? error.message : String(error);
    this.report(error, { operation, path: this.logPath });
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeChain.then(operation, operation);
    this.writeChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async load(): Promise<void> {
    await this.enqueueWrite(() => this.loadStagedSafe());
  }

  /**
   * Load failures other than an unsupported schema version fail closed: the ledger becomes
   * unavailable while the daemon and manual learning keep running. The log is left untouched so
   * evidence survives until the caller repairs it and calls reload().
   */
  private async loadStagedSafe(): Promise<void> {
    try {
      await this.loadStaged();
    } catch (error) {
      if (error instanceof UnsupportedUsageLedgerSchemaVersionError) throw error;
      this.corrupt = error instanceof UsageLedgerCorruptionError;
      this.degraded = true;
      this.degradedReason = error instanceof Error ? error.message : String(error);
      this.loaded = true;
      this.pendingSeparator = false;
      this.recordsSinceCompaction = 0;
    }
  }

  async reload(): Promise<void> {
    await this.load();
  }

  private async readLogText(): Promise<string | null> {
    await this.fs.mkdir(this.llmDir, { recursive: true });
    try {
      return await this.fs.readFile(this.logPath, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return null;
      this.report(error, { operation: 'usage-load', path: this.logPath });
      throw error;
    }
  }

  private async loadStaged(): Promise<void> {
    const text = await this.readLogText();
    const accumulator: ReplayAccumulator = {
      state: createState(),
      migrated: false,
      seededAt: null,
      sawIncrementalRecords: false,
      sawMigrationSeed: false,
    };
    let pendingSeparator = false;
    let recordsSinceCompaction = 0;
    let truncateAtLine = -1;
    if (text !== null && text.length > 0) {
      const replayed = await this.replay(text, accumulator);
      pendingSeparator = replayed.pendingSeparator;
      recordsSinceCompaction = replayed.recordsSinceCompaction;
      truncateAtLine = replayed.truncateAtLine;
    }
    if (truncateAtLine >= 0 && text !== null) {
      // An unterminated final line is an interrupted write, not a complete malformed record.
      // Drop only that tail so a later append cannot turn it into a corrupt complete record;
      // all complete records are preserved byte-for-byte.
      const kept = text.split('\n').slice(0, truncateAtLine);
      const prefix = kept.length > 0 ? `${kept.join('\n')}\n` : '';
      try {
        await this.writeAtomic(this.logPath, prefix);
      } catch (error) {
        this.report(error, { operation: 'usage-repair', path: this.logPath });
        throw error;
      }
      pendingSeparator = false;
    }
    // Swap staged state only after reads succeeded.
    this.state = accumulator.state;
    this.migrated = accumulator.migrated;
    this.migrationIncomplete = accumulator.sawMigrationSeed && !accumulator.migrated;
    if (this.migrationIncomplete) {
      // An interrupted seed can still be completed by the next migrateFromTasks call.
      this.migrationFinalized = false;
    } else if (accumulator.migrated || accumulator.sawIncrementalRecords) {
      this.migrationFinalized = true;
    }
    // Otherwise keep migrationFinalized: a fresh no-op migration is once per process/installation,
    // so a recovery reload must not re-seed retained task usage over pending/incremental spend.
    this.seededAt = accumulator.seededAt;
    this.sawIncrementalRecords = accumulator.sawIncrementalRecords;
    this.sawMigrationSeed = accumulator.sawMigrationSeed;
    this.pendingSeparator = pendingSeparator;
    this.recordsSinceCompaction = recordsSinceCompaction;
    this.loaded = true;
    this.degraded = false;
    this.corrupt = false;
    this.degradedReason = null;
    await this.replayOutbox();
    await this.pruneMigrationSnapshotIfExpired();
    if (
      !this.degraded &&
      !this.corrupt &&
      !this.migrationIncomplete &&
      this.recordsSinceCompaction >= this.compactionThreshold
    ) {
      try {
        await this.rewriteLogFile();
        this.recordsSinceCompaction = 0;
        this.pendingSeparator = false;
      } catch (error) {
        this.report(error, { operation: 'usage-compact', path: this.logPath });
      }
    }
  }

  private async replay(
    text: string,
    accumulator: ReplayAccumulator,
  ): Promise<{
    pendingSeparator: boolean;
    recordsSinceCompaction: number;
    truncateAtLine: number;
  }> {
    const lines = text.split('\n');
    const hasTrailingNewline = text.endsWith('\n');
    let pendingSeparator = false;
    let recordsSinceCompaction = 0;
    let truncateAtLine = -1;
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index] ?? '';
      if (raw.trim().length === 0) continue;
      const isLast = index === lines.length - 1;
      if (isLast && !hasTrailingNewline) {
        pendingSeparator = true;
        truncateAtLine = index;
        break;
      }
      try {
        this.applyWalLine(raw, accumulator);
        recordsSinceCompaction += 1;
      } catch (error) {
        if (error instanceof UnsupportedUsageLedgerSchemaVersionError) {
          this.report(error, { operation: 'usage-load', path: this.logPath, line: index + 1 });
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.report(error, { operation: 'usage-load', path: this.logPath, line: index + 1 });
        throw new UsageLedgerCorruptionError(
          index + 1,
          `Usage ledger record at line ${index + 1} is corrupt: ${message}`,
          { cause: error },
        );
      }
    }
    return { pendingSeparator, recordsSinceCompaction, truncateAtLine };
  }

  private parseWalRecord(raw: string): unknown {
    try {
      return JSON.parse(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Malformed usage ledger record: ${message}`, { cause: error });
    }
  }

  private applyWalLine(raw: string, accumulator: ReplayAccumulator): void {
    const envelope = this.decodeEnvelope(this.parseWalRecord(raw));
    switch (envelope.kind) {
      case 'delta': {
        const payload = parseDeltaPayload(envelope.payload);
        if (payload.call === MIGRATION_CALL) accumulator.sawMigrationSeed = true;
        else accumulator.sawIncrementalRecords = true;
        applyDelta(accumulator.state, payload);
        return;
      }
      case 'period': {
        accumulator.sawIncrementalRecords = true;
        applyPeriodSnapshot(accumulator.state, parsePeriodPayload(envelope.payload));
        return;
      }
      case 'seen': {
        accumulator.sawIncrementalRecords = true;
        const payload = parseSeenPayload(envelope.payload);
        if (!accumulator.state.settled.has(payload.key)) {
          rememberSettled(accumulator.state, payload.key, payload.taskId, payload.periodKey);
        }
        return;
      }
      case 'retire': {
        forgetTaskKeys(accumulator.state, parseRetirePayload(envelope.payload).taskId);
        return;
      }
      case 'meta': {
        const payload = parseMetaPayload(envelope.payload);
        if (payload.migrated) {
          accumulator.migrated = true;
          accumulator.seededAt = payload.seededAt;
        }
        applyMeta(accumulator.state, payload);
      }
    }
  }

  private decodeEnvelope(parsed: unknown): LedgerEnvelope {
    if (!isObject(parsed)) throw new Error('Usage ledger record must be an object');
    const { v, kind, checksum, payload } = parsed;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      throw new Error('Usage ledger record has an invalid schema version');
    }
    if (v > USAGE_LEDGER_SCHEMA_VERSION) {
      throw new UnsupportedUsageLedgerSchemaVersionError(v, USAGE_LEDGER_SCHEMA_VERSION);
    }
    if (!isLedgerKind(kind)) throw new Error('Usage ledger record has an unknown event kind');
    if (typeof checksum !== 'string' || checksum.length === 0) {
      throw new Error('Usage ledger record is missing its checksum');
    }
    if (checksum !== checksumFor(v, kind, payload)) {
      throw new Error('Usage ledger record checksum mismatch');
    }
    return { v, kind, checksum, payload };
  }

  /**
   * Settles one incremental provider-call usage report. The dedup key is taskId/attempt/call;
   * duplicates return applied=false without writing. Unknown cost increments unknownCostCalls
   * independently of known spend.
   */
  async settleUsageDelta(input: UsageDeltaInput): Promise<UsageSettlementResult> {
    this.requireLoaded();
    this.requireReady();
    validateDeltaInput(input);
    const key = usageDeltaKey(input.taskId, input.attempt, input.call);
    const nowMs = input.nowMs ?? this.clock();
    const periodKey = localDayKey(nowMs);
    const normalized = normalizeUsageDelta(input.usage);
    const payload: UsageDeltaPayload = {
      key,
      taskId: input.taskId,
      attempt: input.attempt,
      call: input.call,
      periodKey,
      costUsd: normalized.costUsd,
      costKnown: normalized.costKnown,
      inputTokens: normalized.inputTokens,
      outputTokens: normalized.outputTokens,
      totalTokens: normalized.totalTokens,
      recordedAt: new Date(nowMs).toISOString(),
    };
    const result = await this.enqueueWrite(async () => {
      this.requireReady();
      if (this.state.settled.has(key)) {
        return this.settlementResult(key, periodKey, false, true);
      }
      const line = encodeEnvelope('delta', payload);
      try {
        await this.writeAppendedLines([line], this.pendingSeparator);
      } catch (error) {
        this.pendingSeparator = true;
        this.failClosed(error, 'usage-append');
        throw new UsageLedgerUnavailableError(
          'persistence',
          'Usage ledger write failed; persistence is uncertain',
          { cause: error },
        );
      }
      this.pendingSeparator = false;
      applyDelta(this.state, payload);
      this.recordsSinceCompaction += 1;
      return this.settlementResult(key, periodKey, true, false);
    });
    await this.maybeCompact();
    return result;
  }

  /**
   * Persists one failed settlement delta to the durable outbox with its original nowMs. Used by
   * the gateway only after `settleUsageDelta` fails; normal settlements never touch the outbox.
   * Returns false when the outbox write itself fails; no retries are attempted here.
   */
  async persistOutboxDelta(input: UsageDeltaInput): Promise<boolean> {
    validateDeltaInput(input);
    const key = usageDeltaKey(input.taskId, input.attempt, input.call);
    const nowMs = input.nowMs ?? this.clock();
    const normalized = normalizeUsageDelta(input.usage);
    const payload: UsageDeltaPayload = {
      key,
      taskId: input.taskId,
      attempt: input.attempt,
      call: input.call,
      periodKey: localDayKey(nowMs),
      costUsd: normalized.costUsd,
      costKnown: normalized.costKnown,
      inputTokens: normalized.inputTokens,
      outputTokens: normalized.outputTokens,
      totalTokens: normalized.totalTokens,
      recordedAt: new Date(nowMs).toISOString(),
    };
    const entry: UsageOutboxEntry = { v: USAGE_OUTBOX_SCHEMA_VERSION, ...payload, nowMs };
    const fileName = outboxFileNameFor(key);
    const path = join(this.outboxDir, fileName);
    try {
      await this.fs.mkdir(this.outboxDir, { recursive: true });
      await this.writeOutboxAtomic(path, JSON.stringify(entry));
    } catch (error) {
      this.report(error, { operation: 'usage-outbox', path });
      return false;
    }
    this.outboxPendingFiles.add(fileName);
    return true;
  }

  private async writeOutboxAtomic(path: string, content: string): Promise<void> {
    const tempPath = `${path}.tmp-${this.outboxTempSequence}`;
    this.outboxTempSequence += 1;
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
          this.report(cleanupError, { operation: 'usage-outbox', path: tempPath });
        }
      }
      throw error;
    }
  }

  /**
   * Replays durable outbox entries into the usage WAL before migration and before task retention
   * retires dedup keys. Stops after the first persistence failure; unacked files stay for retry.
   */
  private async listOutboxFiles(): Promise<string[] | null> {
    if (!this.fs.readdir) return null;
    try {
      const names = await this.fs.readdir(this.outboxDir);
      return names.filter((name) => name.endsWith('.json')).sort();
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        this.outboxPendingFiles.clear();
        return null;
      }
      this.failClosed(error, 'usage-outbox');
      return null;
    }
  }

  private async replayOutbox(): Promise<void> {
    const files = await this.listOutboxFiles();
    if (files === null) return;
    this.outboxPendingFiles = new Set(files);
    for (const name of files) {
      if (this.degraded || this.corrupt) return;
      await this.replayOutboxEntry(name);
    }
  }

  private async replayOutboxEntry(name: string): Promise<void> {
    const path = join(this.outboxDir, name);
    let raw: string;
    try {
      raw = await this.fs.readFile(path, 'utf8');
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        this.outboxPendingFiles.delete(name);
        return;
      }
      this.failClosed(error, 'usage-outbox');
      return;
    }
    let entry: { payload: UsageDeltaPayload; nowMs: number };
    try {
      entry = parseOutboxEntry(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.corrupt = true;
      this.degraded = true;
      this.degradedReason = `Usage outbox entry ${name} is corrupt: ${message}`;
      this.report(error, { operation: 'usage-outbox', path });
      return;
    }
    // Pending incremental activity: migration must not seed retained task usage over it. An
    // interrupted migration stays incomplete until its remaining seeds are resolved.
    this.sawIncrementalRecords = true;
    if (!this.migrationIncomplete) this.migrationFinalized = true;
    if (this.state.settled.has(entry.payload.key)) {
      await this.ackOutboxFile(path, name);
      return;
    }
    try {
      await this.writeAppendedLines(
        [encodeEnvelope('delta', entry.payload)],
        this.pendingSeparator,
      );
    } catch (error) {
      this.pendingSeparator = true;
      this.failClosed(error, 'usage-append');
      return;
    }
    this.pendingSeparator = false;
    applyDelta(this.state, entry.payload);
    this.recordsSinceCompaction += 1;
    await this.ackOutboxFile(path, name);
  }

  private async ackOutboxFile(path: string, name: string): Promise<void> {
    try {
      await this.fs.unlink(path);
      this.outboxPendingFiles.delete(name);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        this.outboxPendingFiles.delete(name);
        return;
      }
      this.report(error, { operation: 'usage-outbox', path });
    }
  }

  private settlementResult(
    key: string,
    periodKey: string,
    applied: boolean,
    duplicate: boolean,
  ): UsageSettlementResult {
    const period = readPeriod(this.state, periodKey);
    return {
      applied,
      duplicate,
      key,
      periodKey,
      knownSpendUsd: period.knownSpendUsd,
      unknownCostCalls: period.unknownCostCalls,
      incomplete: period.incomplete,
    };
  }

  /**
   * Admission barrier: waits for queued settlements, fails closed when the ledger is not loaded
   * or its persistence is uncertain, and returns the current local-day totals.
   */
  async admit(nowMs = this.clock()): Promise<UsagePeriodTotals> {
    await this.writeChain;
    this.requireLoaded();
    this.requireReady();
    const periodKey = localDayKey(nowMs);
    return { periodKey, ...readPeriod(this.state, periodKey) };
  }

  period(nowMs = this.clock()): UsagePeriodSnapshot {
    const periodKey = localDayKey(nowMs);
    return {
      periodKey,
      ...readPeriod(this.state, periodKey),
      degraded: this.degraded || this.migrationIncomplete,
      corrupt: this.corrupt,
    };
  }

  snapshot(nowMs = this.clock()): UsagePeriodSnapshot {
    return this.period(nowMs);
  }

  getPeriod(periodKey: string): UsagePeriodTotals {
    return { periodKey, ...readPeriod(this.state, periodKey) };
  }

  /**
   * Retires deduplication keys for a task removed from the durable task store. Daily totals are
   * never reduced; only replay-safety keys whose task can no longer replay are retired.
   */
  async retireTaskKeys(taskId: string): Promise<boolean> {
    if (!taskId) return false;
    this.requireLoaded();
    if (!this.state.taskKeys.has(taskId)) return false;
    const removed = await this.enqueueWrite(async () => {
      this.requireReady();
      if (!this.state.taskKeys.has(taskId)) return false;
      const line = encodeEnvelope('retire', { taskId } satisfies UsageRetirePayload);
      try {
        await this.writeAppendedLines([line], this.pendingSeparator);
      } catch (error) {
        this.pendingSeparator = true;
        this.failClosed(error, 'usage-retire');
        throw new UsageLedgerUnavailableError(
          'persistence',
          'Usage ledger retire write failed; persistence is uncertain',
          { cause: error },
        );
      }
      this.pendingSeparator = false;
      forgetTaskKeys(this.state, taskId);
      this.recordsSinceCompaction += 1;
      return true;
    });
    await this.maybeCompact();
    return removed;
  }

  /**
   * One-time migration of retained task usage into daily totals. Snapshots the prior ledger
   * first, seeds per-task deltas (idempotent across crashes), and marks periods with unpriced or
   * missing usage as incomplete instead of inventing cost. Fresh empty stores write nothing.
   */
  async migrateFromTasks(tasks: readonly TaskRecord[], nowMs = this.clock()): Promise<boolean> {
    this.requireLoaded();
    const migrated = await this.enqueueWrite(async () => {
      this.requireNotDegraded();
      if (this.migrationFinalized) return false;
      if (this.migrated) {
        this.migrationFinalized = true;
        return false;
      }
      if (this.sawIncrementalRecords) {
        // A partially seeded migration mixed with incremental records cannot be completed
        // without guessing which retained totals already include those calls. Stay fail-closed.
        if (this.migrationIncomplete) return false;
        this.migrated = true;
        this.migrationIncomplete = false;
        this.migrationFinalized = true;
        return false;
      }
      const plan = this.planMigration(tasks, nowMs);
      if (
        plan.deltas.length === 0 &&
        plan.incompletePeriods.length === 0 &&
        !this.sawMigrationSeed
      ) {
        this.migrated = true;
        this.migrationIncomplete = false;
        this.migrationFinalized = true;
        return false;
      }
      try {
        await this.ensureMigrationSnapshot();
      } catch (error) {
        this.failClosed(error, 'usage-snapshot');
        throw new UsageLedgerUnavailableError(
          'persistence',
          'Usage ledger migration snapshot failed',
          { cause: error },
        );
      }
      const meta: UsageMetaPayload = {
        migrated: true,
        seededAt: new Date(nowMs).toISOString(),
        incompletePeriods: plan.incompletePeriods,
      };
      const lines: string[] = [];
      for (const delta of plan.deltas) {
        if (!this.state.settled.has(delta.key)) lines.push(encodeEnvelope('delta', delta));
      }
      lines.push(encodeEnvelope('meta', meta));
      try {
        await this.writeAppendedLines(lines, this.pendingSeparator);
      } catch (error) {
        this.pendingSeparator = true;
        this.failClosed(error, 'usage-append');
        throw new UsageLedgerUnavailableError(
          'persistence',
          'Usage ledger migration write failed; persistence is uncertain',
          { cause: error },
        );
      }
      this.pendingSeparator = false;
      for (const delta of plan.deltas) applyDelta(this.state, delta);
      applyMeta(this.state, meta);
      this.migrated = true;
      this.migrationIncomplete = false;
      this.migrationFinalized = true;
      this.seededAt = meta.seededAt;
      this.recordsSinceCompaction += lines.length;
      return true;
    });
    await this.maybeCompact();
    return migrated;
  }

  private migrationPeriodKey(task: TaskRecord, nowMs: number): string {
    const timestamp =
      parseTimestampMs(task.finishedAt) ?? parseTimestampMs(task.createdAt) ?? nowMs;
    return localDayKey(timestamp);
  }

  private planMigration(tasks: readonly TaskRecord[], nowMs: number): MigrationPlan {
    const deltas: UsageDeltaPayload[] = [];
    const incomplete = new Set<string>();
    const recordedAt = new Date(nowMs).toISOString();
    for (const task of tasks) {
      const periodKey = this.migrationPeriodKey(task, nowMs);
      if (!task.usage) {
        if (ACTIVE_TASK_STATUSES[task.status] !== true) incomplete.add(periodKey);
        continue;
      }
      const normalized = normalizeUsageDelta(task.usage);
      if (!normalized.costKnown) incomplete.add(periodKey);
      deltas.push({
        key: usageDeltaKey(task.id, 0, MIGRATION_CALL),
        taskId: task.id,
        attempt: 0,
        call: MIGRATION_CALL,
        periodKey,
        costUsd: normalized.costUsd,
        costKnown: normalized.costKnown,
        inputTokens: normalized.inputTokens,
        outputTokens: normalized.outputTokens,
        totalTokens: normalized.totalTokens,
        recordedAt,
      });
    }
    return { deltas, incompletePeriods: [...incomplete].sort() };
  }

  private async ensureMigrationSnapshot(): Promise<void> {
    try {
      await this.fs.readFile(this.migrationSnapshotPath, 'utf8');
      return;
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    }
    let priorText: string | null = null;
    try {
      priorText = await this.fs.readFile(this.logPath, 'utf8');
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    }
    await this.writeAtomic(this.migrationSnapshotPath, priorText ?? '');
  }

  private async pruneMigrationSnapshotIfExpired(): Promise<void> {
    if (!this.fs.stat) return;
    // An interrupted migration still needs its pre-migration snapshot to resume or roll back.
    if (this.migrationIncomplete) return;
    let mtimeMs: number;
    try {
      ({ mtimeMs } = await this.fs.stat(this.migrationSnapshotPath));
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) return;
      this.report(error, { operation: 'usage-snapshot', path: this.migrationSnapshotPath });
      return;
    }
    if (this.clock() - mtimeMs < this.snapshotTtlMs) return;
    try {
      await this.fs.unlink(this.migrationSnapshotPath);
    } catch (error) {
      if (!isErrnoCode(error, 'ENOENT')) {
        this.report(error, { operation: 'usage-snapshot', path: this.migrationSnapshotPath });
      }
    }
  }

  async flush(): Promise<void> {
    this.requireLoaded();
    await this.writeChain;
    try {
      const handle = await this.fs.open(this.logPath, 'a');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      this.report(error, { operation: 'usage-append', path: this.logPath });
      throw error;
    }
  }

  async compact(): Promise<void> {
    this.requireLoaded();
    this.requireReady();
    await this.enqueueWrite(async () => {
      this.requireReady();
      try {
        await this.rewriteLogFile();
        this.recordsSinceCompaction = 0;
        this.pendingSeparator = false;
      } catch (error) {
        this.report(error, { operation: 'usage-compact', path: this.logPath });
        throw error;
      }
    });
  }

  private async maybeCompact(): Promise<void> {
    if (this.degraded || this.corrupt || this.migrationIncomplete) return;
    if (this.recordsSinceCompaction < this.compactionThreshold) return;
    try {
      await this.compact();
    } catch {
      // compact() already reported the failure; the WAL remains usable.
    }
  }

  private async rewriteLogFile(): Promise<void> {
    const lines: string[] = [];
    for (const periodKey of [...this.state.periods.keys()].sort()) {
      const period = this.state.periods.get(periodKey);
      if (!period) continue;
      const payload: UsagePeriodPayload = {
        periodKey,
        knownSpendUsd: period.knownSpendUsd,
        unknownCostCalls: period.unknownCostCalls,
        incomplete: period.incomplete,
      };
      lines.push(encodeEnvelope('period', payload));
    }
    const seenEntries = [...this.state.settled.entries()].sort(([left], [right]) => {
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    });
    for (const [key, entry] of seenEntries) {
      const payload: UsageSeenPayload = { key, taskId: entry.taskId, periodKey: entry.periodKey };
      lines.push(encodeEnvelope('seen', payload));
    }
    if (this.migrated) {
      const meta: UsageMetaPayload = {
        migrated: true,
        seededAt: this.seededAt ?? new Date(this.clock()).toISOString(),
        incompletePeriods: [],
      };
      lines.push(encodeEnvelope('meta', meta));
    }
    await this.writeAtomic(this.logPath, lines.length > 0 ? `${lines.join('\n')}\n` : '');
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
          this.report(cleanupError, { operation: 'usage-compact', path: tempPath });
        }
      }
      throw error;
    }
  }

  private async writeAppendedLines(lines: string[], separator: boolean): Promise<void> {
    const handle = await this.fs.open(this.logPath, 'a');
    try {
      await handle.writeFile(`${separator ? '\n' : ''}${lines.join('\n')}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /**
   * Restores the pre-migration ledger snapshot for rollback to the previous daemon. By default
   * the ledger is left unloaded so the restored log is not re-migrated until explicitly loaded.
   */
  async restoreMigrationSnapshot(options: UsageLedgerRestoreOptions = {}): Promise<boolean> {
    let restored = false;
    await this.enqueueWrite(async () => {
      let snapshot: string;
      try {
        snapshot = await this.fs.readFile(this.migrationSnapshotPath, 'utf8');
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) return;
        this.report(error, { operation: 'usage-snapshot', path: this.migrationSnapshotPath });
        throw error;
      }
      await this.writeAtomic(this.logPath, snapshot);
      this.state = createState();
      this.migrated = false;
      this.migrationIncomplete = false;
      this.migrationFinalized = false;
      this.seededAt = null;
      this.sawIncrementalRecords = false;
      this.sawMigrationSeed = false;
      this.pendingSeparator = false;
      this.recordsSinceCompaction = 0;
      this.loaded = false;
      this.degraded = false;
      this.corrupt = false;
      this.degradedReason = null;
      try {
        await this.fs.unlink(this.migrationSnapshotPath);
      } catch (error) {
        if (!isErrnoCode(error, 'ENOENT')) {
          this.report(error, { operation: 'usage-snapshot', path: this.migrationSnapshotPath });
        }
      }
      restored = true;
    });
    if (restored && options.reload === true) await this.load();
    return restored;
  }
}

function validateDeltaInput(input: UsageDeltaInput): void {
  if (typeof input.taskId !== 'string' || input.taskId.length === 0) {
    throw new RangeError('Usage delta taskId must not be empty');
  }
  if (!Number.isInteger(input.attempt) || input.attempt < 0) {
    throw new RangeError('Usage delta attempt must be a non-negative integer');
  }
  if (typeof input.call !== 'string' || input.call.length === 0) {
    throw new RangeError('Usage delta call must not be empty');
  }
  if (!isObject(input.usage)) {
    throw new RangeError('Usage delta usage must be an object');
  }
  if (input.nowMs !== undefined && !Number.isFinite(input.nowMs)) {
    throw new RangeError('Usage delta nowMs must be finite');
  }
}
