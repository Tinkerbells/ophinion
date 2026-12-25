import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import {
  DatabaseBackupError,
  DatabaseClosedError,
  DatabaseError,
  DatabaseMigrationError,
  DatabaseOpenError,
  DatabaseSchemaTooNewError,
  DatabaseTransactionError,
} from './errors.js';
import type {
  DaemonDatabase,
  OpenDaemonDatabaseOptions,
  ReadSql,
  SchemaModule,
  SqlRunResult,
  SqlValue,
  WriteSql,
} from './types.js';

export * from './errors.js';
export type * from './types.js';

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 1000;
const DEFAULT_STATEMENT_CACHE_ENTRIES = 256;
const SCHEMA_VERSIONS_TABLE = 'schema_versions';
const SCHEMA_MODULE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const SCHEMA_VERSION_COLUMNS =
  'module TEXT PRIMARY KEY, version INTEGER NOT NULL, ' +
  'min_reader_version INTEGER NOT NULL, updated_at TEXT NOT NULL';

interface StoredVersion {
  readonly version: number;
  readonly minReaderVersion: number;
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === 'string' ? code : undefined;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function validateModules(modules: readonly SchemaModule[]): void {
  const names = new Set<string>();
  for (const module of modules) {
    if (typeof module.name !== 'string' || !SCHEMA_MODULE_NAME.test(module.name)) {
      throw new RangeError('Schema module names must be bounded lowercase identifiers');
    }
    if (names.has(module.name)) {
      throw new RangeError(`Schema module '${module.name}' is registered more than once`);
    }
    names.add(module.name);
    if (!Array.isArray(module.migrations)) {
      throw new RangeError(`Schema module '${module.name}' must declare migrations`);
    }
    for (const migration of module.migrations) {
      if (typeof migration.up !== 'function') {
        throw new RangeError(`Schema module '${module.name}' has an invalid migration`);
      }
    }
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return false;
    throw error;
  }
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r').catch(() => undefined);
  if (handle === undefined) return;
  try {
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
    await handle.close();
  }
}

async function prepareParent(path: string): Promise<void> {
  const directory = dirname(path);
  if (await fileExists(directory)) return;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function ensureFileExists(path: string): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600);
    await handle.close();
  } catch (error) {
    if (errorCodeOf(error) !== 'EEXIST') throw error;
  }
}

async function tightenDatabaseFiles(path: string): Promise<void> {
  await chmod(path, 0o600);
  for (const suffix of ['-wal', '-shm']) {
    try {
      await chmod(`${path}${suffix}`, 0o600);
    } catch (error) {
      if (errorCodeOf(error) !== 'ENOENT') throw error;
    }
  }
}

interface PragmaRow {
  readonly journal_mode?: unknown;
  readonly busy?: unknown;
}

function readSchemaVersions(connection: DatabaseSync): Map<string, StoredVersion> {
  const exists = connection
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_versions'",
    )
    .get();
  if (exists === undefined) return new Map();
  const rows = connection
    .prepare('SELECT module, version, min_reader_version FROM schema_versions ORDER BY module')
    .all();
  const versions = new Map<string, StoredVersion>();
  for (const row of rows) {
    const module = row.module;
    const version = row.version;
    const minReaderVersion = row.min_reader_version;
    if (
      typeof module !== 'string' ||
      !SCHEMA_MODULE_NAME.test(module) ||
      typeof version !== 'number' ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      typeof minReaderVersion !== 'number' ||
      !Number.isSafeInteger(minReaderVersion) ||
      minReaderVersion < 1 ||
      minReaderVersion > version ||
      versions.has(module)
    ) {
      throw new Error('Schema version metadata is malformed');
    }
    versions.set(module, { version, minReaderVersion });
  }
  return versions;
}

function assertCompatibleModules(
  path: string,
  modules: readonly SchemaModule[],
  storedVersions: ReadonlyMap<string, StoredVersion>,
): void {
  for (const module of modules) {
    const stored = storedVersions.get(module.name);
    if (stored === undefined) continue;
    const known = module.migrations.length;
    const required = Math.max(stored.version, stored.minReaderVersion);
    if (required > known) {
      throw new DatabaseSchemaTooNewError(path, module.name, required, known);
    }
  }
}

function countUserSchemaObjects(connection: DatabaseSync): number {
  const row = connection
    .prepare("SELECT count(*) AS count FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
    .get();
  if (typeof row?.count !== 'number') throw new Error('Unable to read database schema');
  return row.count;
}

function configureConnection(connection: DatabaseSync, path: string, isEmpty: boolean): void {
  const memory = path === ':memory:';
  connection.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
  connection.exec('PRAGMA foreign_keys = ON');
  connection.exec('PRAGMA synchronous = FULL');
  connection.exec('PRAGMA checkpoint_fullfsync = ON');
  connection.exec('PRAGMA temp_store = MEMORY');
  connection.exec('PRAGMA secure_delete = ON');
  if (isEmpty) connection.exec('PRAGMA auto_vacuum = INCREMENTAL');
  if (memory) return;
  const journal = connection.prepare('PRAGMA journal_mode = WAL').get() as PragmaRow | undefined;
  if (journal?.journal_mode !== 'wal') {
    throw new Error('Unable to enable write-ahead logging');
  }
  connection.exec(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES}`);
}

function hasPendingMigrations(
  modules: readonly SchemaModule[],
  storedVersions: ReadonlyMap<string, StoredVersion>,
): boolean {
  return modules.some(
    (module) => (storedVersions.get(module.name)?.version ?? 0) < module.migrations.length,
  );
}

function backupFileName(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `pre-upgrade-${stamp}-${randomUUID().slice(0, 8)}.db`;
}

async function verifyBackupFile(path: string): Promise<void> {
  let connection: DatabaseSync | undefined;
  try {
    connection = new DatabaseSync(path, { readOnly: true, timeout: DEFAULT_BUSY_TIMEOUT_MS });
    const rows = connection.prepare('PRAGMA integrity_check').all();
    const values = rows.map((row) => Object.values(row)[0]);
    if (values.length !== 1 || values[0] !== 'ok') {
      throw new Error('SQLite integrity check did not pass');
    }
  } catch (error) {
    if (error instanceof DatabaseBackupError) throw error;
    throw new DatabaseBackupError(`Database backup at ${path} failed verification`, {
      cause: error,
    });
  } finally {
    try {
      connection?.close();
    } catch {
      // A verification failure already carries the primary error.
    }
  }
}

/** Validates that a database file passes SQLite's integrity check. */
export async function verifyDatabaseIntegrity(path: string): Promise<void> {
  await verifyBackupFile(path);
}

async function createPreUpgradeBackup(
  connection: DatabaseSync,
  databasePath: string,
  backupDirectory: string,
  now: () => Date,
): Promise<string> {
  const finalPath = join(backupDirectory, backupFileName(now()));
  const temporaryPath = `${finalPath}.tmp-${randomUUID()}`;
  try {
    await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
    connection.exec('PRAGMA wal_checkpoint(PASSIVE)');
    await sqliteBackup(connection, temporaryPath);
    await chmod(temporaryPath, 0o600);
    await syncFile(temporaryPath);
    await verifyBackupFile(temporaryPath);
    await rename(temporaryPath, finalPath);
    await syncDirectory(backupDirectory);
    return finalPath;
  } catch (error) {
    try {
      await unlink(temporaryPath);
    } catch {
      // The primary backup failure is more useful than a cleanup failure.
    }
    if (error instanceof DatabaseBackupError) throw error;
    throw new DatabaseBackupError('Could not create a pre-upgrade database backup', {
      cause: error,
    });
  }
}

class StatementCache {
  private readonly entries = new Map<string, StatementSync>();

  constructor(
    private readonly connection: DatabaseSync,
    private readonly maxEntries: number,
  ) {}

  get(sql: string): StatementSync {
    const cached = this.entries.get(sql);
    if (cached !== undefined) {
      this.entries.delete(sql);
      this.entries.set(sql, cached);
      return cached;
    }
    const prepared = this.connection.prepare(sql);
    if (this.maxEntries > 0) {
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
      this.entries.set(sql, prepared);
    }
    return prepared;
  }

  evict(sql: string, statement: StatementSync): void {
    if (this.entries.get(sql) === statement) this.entries.delete(sql);
  }

  clear(): void {
    this.entries.clear();
  }
}

class ScopedSql implements WriteSql {
  private valid = true;
  private readonly iterators = new Set<() => void>();

  constructor(
    private readonly connection: DatabaseSync,
    private readonly cache: StatementCache,
  ) {}

  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined {
    const statement = this.statement(sql);
    try {
      return statement.get(...params) as T | undefined;
    } catch (error) {
      this.evictOnError(sql, statement);
      throw error;
    }
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[] {
    const statement = this.statement(sql);
    try {
      return statement.all(...params) as T[];
    } catch (error) {
      this.evictOnError(sql, statement);
      throw error;
    }
  }

  iterate<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): IterableIterator<T> {
    this.assertValid();
    const rows = this.connection.prepare(sql).iterate(...params);
    let done = false;
    const close = (): void => {
      if (done) return;
      done = true;
      this.iterators.delete(close);
      rows.return?.();
    };
    const iterator: IterableIterator<T> = {
      [Symbol.iterator]() {
        return this;
      },
      next: () => {
        this.assertValid();
        if (done) return { done: true, value: undefined };
        const result = rows.next();
        if (result.done) close();
        return result.done
          ? { done: true, value: undefined }
          : { done: false, value: result.value as T };
      },
      return: () => {
        close();
        return { done: true, value: undefined };
      },
    };
    this.iterators.add(close);
    return iterator;
  }

  run(sql: string, ...params: SqlValue[]): SqlRunResult {
    const statement = this.statement(sql);
    try {
      const result = statement.run(...params);
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    } catch (error) {
      this.evictOnError(sql, statement);
      throw error;
    }
  }

  exec(sql: string): void {
    this.assertValid();
    this.connection.exec(sql);
  }

  close(): void {
    this.valid = false;
    for (const closeIterator of Array.from(this.iterators)) {
      try {
        closeIterator();
      } catch {
        // Iteration cleanup must not replace the callback's result or error.
      }
    }
    this.iterators.clear();
  }

  private statement(sql: string): StatementSync {
    this.assertValid();
    return this.cache.get(sql);
  }

  private evictOnError(sql: string, statement: StatementSync): void {
    this.cache.evict(sql, statement);
  }

  private assertValid(): void {
    if (!this.valid) {
      throw new DatabaseTransactionError('A database handle was used after its transaction ended');
    }
  }
}

function scopeCallback<T>(
  connection: DatabaseSync,
  cache: StatementCache,
  fn: (sql: WriteSql) => T,
): T {
  const scoped = new ScopedSql(connection, cache);
  try {
    const result = fn(scoped);
    if (isThenable(result)) {
      throw new DatabaseTransactionError('Database transaction callbacks must be synchronous');
    }
    return result;
  } finally {
    scoped.close();
  }
}

function migrateModule(input: {
  readonly scoped: WriteSql;
  readonly module: SchemaModule;
  readonly stored: StoredVersion | undefined;
  readonly now: () => Date;
}): void {
  const { scoped, module, stored, now } = input;
  const from = stored?.version ?? 0;
  const known = module.migrations.length;
  if (from >= known) return;
  let minReaderVersion = Math.max(stored?.minReaderVersion ?? 0, 1);
  for (let index = from; index < known; index += 1) {
    const migration = module.migrations[index];
    if (migration === undefined) throw new Error('Migration index is out of bounds');
    const result = migration.up(scoped);
    if (isThenable(result)) {
      throw new Error('Database migration callbacks must be synchronous');
    }
    if (migration.breaking === true) minReaderVersion = index + 1;
  }
  scoped.run(
    `INSERT INTO ${SCHEMA_VERSIONS_TABLE} ` +
      '(module, version, min_reader_version, updated_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (module) DO UPDATE SET version = excluded.version, ' +
      'min_reader_version = excluded.min_reader_version, updated_at = excluded.updated_at',
    module.name,
    known,
    minReaderVersion,
    now().toISOString(),
  );
}

function applyMigrations(
  connection: DatabaseSync,
  modules: readonly SchemaModule[],
  storedVersions: ReadonlyMap<string, StoredVersion>,
  now: () => Date,
  cache: StatementCache,
): void {
  connection.exec('BEGIN IMMEDIATE');
  let currentModule: string | undefined;
  try {
    const scoped = new ScopedSql(connection, cache);
    try {
      scoped.exec(
        `CREATE TABLE IF NOT EXISTS ${SCHEMA_VERSIONS_TABLE} (${SCHEMA_VERSION_COLUMNS})`,
      );
      for (const module of modules) {
        currentModule = module.name;
        migrateModule({
          scoped,
          module,
          stored: storedVersions.get(module.name),
          now,
        });
      }
    } finally {
      scoped.close();
    }
    connection.exec('COMMIT');
  } catch (error) {
    try {
      connection.exec('ROLLBACK');
    } catch {
      // Preserve the migration failure rather than a rollback error.
    }
    throw new DatabaseMigrationError(currentModule, error);
  }
}

class SqliteDaemonDatabase implements DaemonDatabase {
  private state: 'none' | 'read' | 'write' = 'none';
  private savepointCounter = 0;
  private closed = false;

  constructor(
    readonly path: string,
    private readonly connection: DatabaseSync,
    private readonly cache: StatementCache,
    private readonly onCheckpointError?: (error: unknown) => void,
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }

  read<T>(fn: (sql: ReadSql) => T): T {
    this.assertOpen();
    if (this.state !== 'none') return scopeCallback(this.connection, this.cache, fn);
    return this.runTransaction('read', 'BEGIN', fn);
  }

  write<T>(fn: (sql: WriteSql) => T): T {
    this.assertOpen();
    if (this.state === 'read') {
      throw new DatabaseTransactionError('Cannot write inside a read transaction');
    }
    if (this.state === 'write') return this.savepoint(fn);
    return this.runTransaction('write', 'BEGIN IMMEDIATE', fn);
  }

  close(): void {
    if (this.closed) return;
    if (this.state !== 'none') {
      throw new DatabaseTransactionError('Cannot close the database inside a transaction');
    }
    this.closed = true;
    if (this.path !== ':memory:') {
      try {
        const checkpoint = this.connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
          PragmaRow | undefined;
        if (checkpoint?.busy) {
          this.onCheckpointError?.(new Error('Database WAL checkpoint was blocked'));
        }
      } catch (error) {
        this.onCheckpointError?.(error);
      }
    }
    this.cache.clear();
    try {
      this.connection.close();
    } catch (error) {
      throw new DatabaseOpenError(this.path, error);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new DatabaseClosedError();
  }

  private runTransaction<T>(state: 'read' | 'write', begin: string, fn: (sql: WriteSql) => T): T {
    this.connection.exec(begin);
    this.state = state;
    try {
      const result = scopeCallback(this.connection, this.cache, fn);
      this.connection.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.connection.exec('ROLLBACK');
      } catch {
        // Preserve the transaction failure rather than a rollback error.
      }
      throw error;
    } finally {
      this.state = 'none';
    }
  }

  private savepoint<T>(fn: (sql: WriteSql) => T): T {
    const name = `daemon_sp_${++this.savepointCounter}`;
    this.connection.exec(`SAVEPOINT ${name}`);
    try {
      const result = scopeCallback(this.connection, this.cache, fn);
      this.connection.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      try {
        this.connection.exec(`ROLLBACK TO ${name}`);
        this.connection.exec(`RELEASE ${name}`);
      } catch {
        // Preserve the nested failure rather than a savepoint cleanup error.
      }
      throw error;
    }
  }
}

async function migrateIfNeeded(input: {
  readonly connection: DatabaseSync;
  readonly path: string;
  readonly modules: readonly SchemaModule[];
  readonly storedVersions: ReadonlyMap<string, StoredVersion>;
  readonly memory: boolean;
  readonly isEmpty: boolean;
  readonly backupDirectory: string;
  readonly now: () => Date;
  readonly cache: StatementCache;
}): Promise<void> {
  if (!hasPendingMigrations(input.modules, input.storedVersions)) return;
  if (!input.memory && !input.isEmpty) {
    await createPreUpgradeBackup(input.connection, input.path, input.backupDirectory, input.now);
  }
  applyMigrations(input.connection, input.modules, input.storedVersions, input.now, input.cache);
  if (!input.memory) await tightenDatabaseFiles(input.path);
}

/** Opens the daemon database, validates versions and applies pending migrations. */
export async function openDaemonDatabase(
  options: OpenDaemonDatabaseOptions,
): Promise<DaemonDatabase> {
  if (typeof options.path !== 'string' || options.path.trim().length === 0) {
    throw new RangeError('Daemon database path is required');
  }
  validateModules(options.modules);
  const memory = options.path === ':memory:';
  const path = memory ? options.path : resolve(options.path);
  const maxCachedStatements = options.maxCachedStatements ?? DEFAULT_STATEMENT_CACHE_ENTRIES;
  if (!Number.isSafeInteger(maxCachedStatements) || maxCachedStatements < 0) {
    throw new RangeError('maxCachedStatements must be a non-negative integer');
  }
  const now = options.now ?? (() => new Date());
  const backupDirectory = options.backupDirectory ?? join(dirname(path), 'pre-upgrade');
  let connection: DatabaseSync | undefined;
  try {
    if (!memory) {
      await prepareParent(path);
      await ensureFileExists(path);
    }
    connection = new DatabaseSync(path, { timeout: DEFAULT_BUSY_TIMEOUT_MS });
    const cache = new StatementCache(connection, maxCachedStatements);
    connection.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS}`);
    const storedVersions = readSchemaVersions(connection);
    assertCompatibleModules(path, options.modules, storedVersions);
    const isEmpty = countUserSchemaObjects(connection) === 0;
    configureConnection(connection, path, isEmpty);
    if (!memory) await tightenDatabaseFiles(path);
    await migrateIfNeeded({
      connection,
      path,
      modules: options.modules,
      storedVersions,
      memory,
      isEmpty,
      backupDirectory,
      now,
      cache,
    });
    return new SqliteDaemonDatabase(path, connection, cache, options.onCheckpointError);
  } catch (error) {
    try {
      connection?.close();
    } catch {
      // Preserve the open failure.
    }
    if (error instanceof DatabaseError) throw error;
    throw new DatabaseOpenError(path, error);
  }
}
