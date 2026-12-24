// Append-only learning journal and atomic derived-state snapshot store under `<dataDir>/learning/`.

import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, truncate, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  LEARNING_SCHEMA_VERSION,
  type LearningJournalEvent,
  type LearningJournalRecord,
} from '@ophinion/protocol/learning/descriptor';
import {
  LearningJournalEventSchema,
  LearningJournalRecordSchema,
} from '@ophinion/protocol/learning/schemas';
import { parseSerializedLearningState, type SerializedLearningState } from './model.js';

export type LearningJournalErrorCode =
  'io' | 'malformed' | 'sequence' | 'schema' | 'closed' | 'invalid_event' | 'invalid_snapshot';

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

export interface LearningSnapshot {
  schemaVersion: typeof LEARNING_SCHEMA_VERSION;
  journalSeq: number;
  state: SerializedLearningState;
}

export interface LearningJournalLoadResult {
  events: LearningJournalRecord[];
  snapshot: LearningSnapshot | null;
  lastSeq: number;
  needsSeparator: boolean;
  warnings: string[];
}

export interface LearningJournalOptions {
  dataDir: string;
  /** Milliseconds clock used for `recordedAt`. Defaults to `Date.now`. */
  now?: () => number;
  onError?: (error: unknown, context: string) => void;
}

interface JournalFileRead {
  events: LearningJournalRecord[];
  lastSeq: number;
  needsSeparator: boolean;
  /** Byte offset to truncate an ignored unterminated crash fragment before appending. */
  repairOffset: number | null;
}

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

export class LearningJournal {
  readonly journalPath: string;
  readonly snapshotPath: string;
  private readonly directory: string;
  private readonly now: () => number;
  private readonly onError: (error: unknown, context: string) => void;
  private queue: Promise<void> = Promise.resolve();
  private lastSeqValue = 0;
  private needsSeparatorValue = false;
  private repairOffsetValue: number | null = null;
  private loadedValue = false;
  private closed = false;

  constructor(options: LearningJournalOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new RangeError('LearningJournal requires a dataDir');
    }
    this.directory = join(resolve(options.dataDir), 'learning');
    this.journalPath = join(this.directory, 'journal.jsonl');
    this.snapshotPath = join(this.directory, 'snapshot.json');
    this.now = options.now ?? Date.now;
    this.onError =
      options.onError ??
      ((error, context) => console.error(`[ophinion/daemon] learning journal ${context}`, error));
  }

  get lastSeq(): number {
    return this.lastSeqValue;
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

  private schemaVersionError(version: unknown, lineNumber: number | null): LearningSchemaError {
    const where =
      lineNumber === null
        ? `Learning journal at ${this.journalPath}`
        : `Learning journal at ${this.journalPath} line ${lineNumber}`;
    if (
      typeof version === 'number' &&
      Number.isInteger(version) &&
      version > LEARNING_SCHEMA_VERSION
    ) {
      return new LearningSchemaError(
        `${where} uses newer schema version ${version} (supported: ${LEARNING_SCHEMA_VERSION})`,
      );
    }
    return new LearningSchemaError(
      `${where} uses an unsupported schema version (supported: ${LEARNING_SCHEMA_VERSION})`,
    );
  }

  private parseCompleteLine(
    line: string,
    lineNumber: number,
    expectedSeq: number,
  ): LearningJournalRecord {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new LearningJournalError(
        'malformed',
        `Learning journal at ${this.journalPath} line ${lineNumber} is not valid JSON`,
      );
    }
    if (!isPlainRecord(raw)) {
      throw new LearningJournalError(
        'malformed',
        `Learning journal at ${this.journalPath} line ${lineNumber} is not a record object`,
      );
    }
    if (raw.schemaVersion !== undefined && raw.schemaVersion !== LEARNING_SCHEMA_VERSION) {
      throw this.schemaVersionError(raw.schemaVersion, lineNumber);
    }
    const parsed = LearningJournalRecordSchema.safeParse(raw);
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path.join('.') ?? '';
      const suffix = field.length > 0 ? ` at ${field}` : '';
      throw new LearningJournalError(
        'malformed',
        `Learning journal at ${this.journalPath} line ${lineNumber} has a malformed record${suffix}`,
      );
    }
    const record = parsed.data as LearningJournalRecord;
    if (record.seq !== expectedSeq) {
      const detail =
        record.seq > expectedSeq
          ? `sequence gap (expected ${expectedSeq}, found ${record.seq})`
          : `out-of-order sequence (expected ${expectedSeq}, found ${record.seq})`;
      throw new LearningJournalError(
        'sequence',
        `Learning journal at ${this.journalPath} line ${lineNumber} has a ${detail}`,
      );
    }
    return record;
  }

  private parseTrailingFragment(
    fragment: string,
    lineNumber: number,
    expectedSeq: number,
  ): LearningJournalRecord | null {
    let raw: unknown;
    try {
      raw = JSON.parse(fragment);
    } catch {
      return null;
    }
    if (!isPlainRecord(raw)) return null;
    if (raw.schemaVersion !== undefined && raw.schemaVersion !== LEARNING_SCHEMA_VERSION) {
      throw this.schemaVersionError(raw.schemaVersion, lineNumber);
    }
    const parsed = LearningJournalRecordSchema.safeParse(raw);
    if (!parsed.success) return null;
    const record = parsed.data as LearningJournalRecord;
    if (record.seq !== expectedSeq) {
      const detail =
        record.seq > expectedSeq
          ? `sequence gap (expected ${expectedSeq}, found ${record.seq})`
          : `out-of-order sequence (expected ${expectedSeq}, found ${record.seq})`;
      throw new LearningJournalError(
        'sequence',
        `Learning journal at ${this.journalPath} line ${lineNumber} has a ${detail}`,
      );
    }
    return record;
  }

  private parseJournalContent(content: string): JournalFileRead {
    const events: LearningJournalRecord[] = [];
    let expectedSeq = 1;
    let lastSeq = 0;
    let needsSeparator = false;
    let repairOffset: number | null = null;
    const lines = content.split('\n');
    const completeCount = lines.length - 1;
    for (let index = 0; index < completeCount; index += 1) {
      const line = lines[index];
      if (line === undefined) continue;
      const record = this.parseCompleteLine(line, index + 1, expectedSeq);
      events.push(record);
      expectedSeq = record.seq + 1;
      lastSeq = record.seq;
    }
    if (content.length > 0 && !content.endsWith('\n')) {
      needsSeparator = true;
      const fragment = lines[lines.length - 1] ?? '';
      if (fragment.length > 0) {
        const record = this.parseTrailingFragment(fragment, lines.length, expectedSeq);
        if (record !== null) {
          events.push(record);
          lastSeq = record.seq;
        } else {
          const lastNewline = content.lastIndexOf('\n');
          const committedPrefix = content.slice(0, lastNewline + 1);
          repairOffset = Buffer.byteLength(committedPrefix, 'utf8');
        }
      }
    }
    return { events, lastSeq, needsSeparator, repairOffset };
  }

  private async readJournalFile(): Promise<JournalFileRead> {
    let content: string;
    try {
      content = await readFile(this.journalPath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) {
        return { events: [], lastSeq: 0, needsSeparator: false, repairOffset: null };
      }
      throw new LearningJournalError(
        'io',
        `Failed to read learning journal at ${this.journalPath}`,
        { cause: error },
      );
    }
    return this.parseJournalContent(content);
  }

  private async readSnapshot(lastSeq: number): Promise<{
    snapshot: LearningSnapshot | null;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    let content: string;
    try {
      content = await readFile(this.snapshotPath, 'utf8');
    } catch (error) {
      if (isNotFoundError(error)) return { snapshot: null, warnings };
      warnings.push(`Learning snapshot at ${this.snapshotPath} could not be read and was ignored`);
      this.report(error, 'snapshot:read');
      return { snapshot: null, warnings };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      warnings.push(`Learning snapshot at ${this.snapshotPath} is not valid JSON and was ignored`);
      return { snapshot: null, warnings };
    }
    if (!isPlainRecord(raw)) {
      warnings.push(`Learning snapshot at ${this.snapshotPath} is malformed and was ignored`);
      return { snapshot: null, warnings };
    }
    const version = raw.schemaVersion;
    if (
      typeof version === 'number' &&
      Number.isInteger(version) &&
      version > LEARNING_SCHEMA_VERSION
    ) {
      throw new LearningSchemaError(
        `Learning snapshot at ${this.snapshotPath} uses newer schema version ${version} (supported: ${LEARNING_SCHEMA_VERSION})`,
      );
    }
    if (version !== LEARNING_SCHEMA_VERSION) {
      warnings.push(
        `Learning snapshot at ${this.snapshotPath} uses an unsupported schema version and was ignored`,
      );
      return { snapshot: null, warnings };
    }
    const journalSeq = raw.journalSeq;
    if (typeof journalSeq !== 'number' || !Number.isSafeInteger(journalSeq) || journalSeq < 0) {
      warnings.push(
        `Learning snapshot at ${this.snapshotPath} has an invalid journal sequence and was ignored`,
      );
      return { snapshot: null, warnings };
    }
    if (journalSeq > lastSeq) {
      warnings.push(
        `Learning snapshot at ${this.snapshotPath} is ahead of the journal tail and was ignored`,
      );
      return { snapshot: null, warnings };
    }
    const state = parseSerializedLearningState(raw.state);
    if (state === null) {
      warnings.push(
        `Learning snapshot at ${this.snapshotPath} has a malformed state and was ignored`,
      );
      return { snapshot: null, warnings };
    }
    return {
      snapshot: { schemaVersion: LEARNING_SCHEMA_VERSION, journalSeq, state },
      warnings,
    };
  }

  private async readFromDisk(): Promise<LearningJournalLoadResult> {
    const journal = await this.readJournalFile();
    const snapshotRead = await this.readSnapshot(journal.lastSeq);
    for (const warning of snapshotRead.warnings) {
      this.report(new Error(warning), 'snapshot:ignored');
    }
    this.lastSeqValue = journal.lastSeq;
    this.needsSeparatorValue = journal.needsSeparator;
    this.repairOffsetValue = journal.repairOffset;
    this.loadedValue = true;
    return {
      events: journal.events,
      snapshot: snapshotRead.snapshot,
      lastSeq: journal.lastSeq,
      needsSeparator: journal.needsSeparator,
      warnings: snapshotRead.warnings,
    };
  }

  /** Reads the journal and optional snapshot, validating committed data. */
  load(): Promise<LearningJournalLoadResult> {
    if (this.closed) {
      return Promise.reject(new LearningJournalError('closed', 'Learning journal is closed'));
    }
    return this.enqueue(() => this.readFromDisk());
  }

  /** Appends one immutable event after validating it and assigning the next sequence. */
  append(event: LearningJournalEvent): Promise<LearningJournalRecord> {
    if (this.closed) {
      return Promise.reject(new LearningJournalError('closed', 'Learning journal is closed'));
    }
    return this.enqueue(async () => {
      if (!this.loadedValue) await this.readFromDisk();
      const parsedEvent = LearningJournalEventSchema.safeParse(event);
      if (!parsedEvent.success) {
        throw new LearningJournalError(
          'invalid_event',
          'Learning journal event does not match the learning event schema',
        );
      }
      if (this.lastSeqValue >= Number.MAX_SAFE_INTEGER) {
        throw new LearningJournalError(
          'sequence',
          `Learning journal at ${this.journalPath} sequence space is exhausted`,
        );
      }
      const nowMs = this.now();
      if (!Number.isFinite(nowMs)) {
        throw new LearningJournalError(
          'invalid_event',
          'Learning journal clock returned an invalid timestamp',
        );
      }
      const record = {
        schemaVersion: LEARNING_SCHEMA_VERSION,
        seq: this.lastSeqValue + 1,
        type: parsedEvent.data.type,
        payload: parsedEvent.data.payload,
        recordedAt: new Date(nowMs).toISOString(),
      } as LearningJournalRecord;
      const line = JSON.stringify(record);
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
        if (this.repairOffsetValue !== null) {
          await truncate(this.journalPath, this.repairOffsetValue);
          this.repairOffsetValue = null;
          this.needsSeparatorValue = false;
        }
        const prefix = this.needsSeparatorValue ? '\n' : '';
        await appendFile(this.journalPath, `${prefix}${line}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch (error) {
        // A partial write or failed repair makes the in-memory offset stale; reload before the
        // next append so the crash-tail repair path decides the safe committed prefix.
        this.loadedValue = false;
        throw new LearningJournalError(
          'io',
          `Failed to append to learning journal at ${this.journalPath}`,
          { cause: error },
        );
      }
      this.lastSeqValue = record.seq;
      this.needsSeparatorValue = false;
      return record;
    });
  }

  /** Atomically writes a snapshot for a committed journal sequence prefix. */
  writeSnapshot(journalSeq: number, state: SerializedLearningState): Promise<LearningSnapshot> {
    if (this.closed) {
      return Promise.reject(new LearningJournalError('closed', 'Learning journal is closed'));
    }
    return this.enqueue(async () => {
      if (!this.loadedValue) await this.readFromDisk();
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
      const snapshot: LearningSnapshot = {
        schemaVersion: LEARNING_SCHEMA_VERSION,
        journalSeq,
        state: normalizedState,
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
        await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
        await rename(tempPath, this.snapshotPath);
      } catch (error) {
        try {
          await unlink(tempPath);
        } catch (cleanupError) {
          if (!isNotFoundError(cleanupError)) {
            this.report(cleanupError, 'snapshot:cleanup');
          }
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

  /** Waits for queued appends and snapshot writes. */
  async flush(): Promise<void> {
    await this.queue;
  }

  /** Stops accepting new writes after the already-queued ones settle. */
  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}
