import type { SQLInputValue } from 'node:sqlite';

export type SqlValue = SQLInputValue;

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface ReadSql {
  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[];
  iterate<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): IterableIterator<T>;
}

export interface WriteSql extends ReadSql {
  run(sql: string, ...params: SqlValue[]): SqlRunResult;
  exec(sql: string): void;
}

export interface DatabaseMigration {
  readonly up: (sql: WriteSql) => void;
  readonly breaking?: boolean;
}

export interface SchemaModule {
  readonly name: string;
  readonly migrations: readonly DatabaseMigration[];
}

export interface DaemonDatabase {
  readonly path: string;
  readonly isClosed: boolean;
  read<T>(fn: (sql: ReadSql) => T): T;
  write<T>(fn: (sql: WriteSql) => T): T;
  close(): void;
}

export interface OpenDaemonDatabaseOptions {
  /** Database path, or `:memory:` for an in-memory test database. */
  readonly path: string;
  readonly modules: readonly SchemaModule[];
  /** Clock used for schema version timestamps; defaults to the current time. */
  readonly now?: () => Date;
  /** Directory for pre-upgrade backups; defaults to `<database directory>/pre-upgrade`. */
  readonly backupDirectory?: string;
  /** Bound on cached prepared statements; defaults to 256. */
  readonly maxCachedStatements?: number;
  /** Reported when a best-effort close checkpoint fails; close still releases the handle. */
  readonly onCheckpointError?: (error: unknown) => void;
  /** Reported for non-fatal runtime issues such as WAL checkpointer failures or fallback. */
  readonly onWarning?: (message: string, error?: unknown) => void;
}
