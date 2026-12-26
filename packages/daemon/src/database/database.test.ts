import { copyFileSync, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  DatabaseBackupError,
  DatabaseCloseError,
  DatabaseClosedError,
  DatabaseMigrationError,
  DatabaseOpenError,
  DatabaseSchemaTooNewError,
  DatabaseTransactionError,
  openDaemonDatabase,
  verifyDatabaseIntegrity,
  type DaemonDatabase,
  type SchemaModule,
} from './index.js';

let directory: string;
let databasePath: string;
const opened: DaemonDatabase[] = [];

const notesV1: SchemaModule = {
  name: 'notes',
  migrations: [
    {
      up: (sql) =>
        sql.exec('CREATE TABLE notes_items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)'),
    },
  ],
};

const notesV2: SchemaModule = {
  name: 'notes',
  migrations: [
    ...notesV1.migrations,
    {
      up: (sql) =>
        sql.exec('CREATE TABLE notes_tags (id INTEGER PRIMARY KEY, label TEXT NOT NULL)'),
    },
  ],
};

const notesBreakingV3: SchemaModule = {
  name: 'notes',
  migrations: [
    ...notesV2.migrations,
    {
      breaking: true,
      up: (sql) => sql.exec('CREATE TABLE notes_audit (id INTEGER PRIMARY KEY)'),
    },
  ],
};

const notesAdditiveV4: SchemaModule = {
  name: 'notes',
  migrations: [
    ...notesBreakingV3.migrations,
    {
      up: (sql) => sql.exec('ALTER TABLE notes_items ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0'),
    },
  ],
};

async function open(
  modules: readonly SchemaModule[],
  options: Partial<Parameters<typeof openDaemonDatabase>[0]> = {},
): Promise<DaemonDatabase> {
  const database = await openDaemonDatabase({ path: databasePath, modules, ...options });
  opened.push(database);
  return database;
}

async function closeAll(): Promise<void> {
  for (const database of opened.splice(0)) database.close();
}

function schemaVersions(database: DaemonDatabase): unknown {
  return database.read((sql) =>
    sql.all('SELECT module, version, min_reader_version FROM schema_versions ORDER BY module'),
  );
}

async function backupFiles(): Promise<string[]> {
  const backupDirectory = join(directory, 'pre-upgrade');
  try {
    return (await readdir(backupDirectory)).filter((name) => name.endsWith('.db'));
  } catch {
    return [];
  }
}

interface DatabaseInternals {
  readonly cache: { readonly entries: Map<string, unknown> };
  readonly checkpointer: {
    readonly kind: string;
    readonly worker?: { readonly worker: { terminate(): Promise<number> } };
  };
  connection: { close(): void };
}

function databaseInternals(database: DaemonDatabase): DatabaseInternals {
  // Tests inspect private runtime state to prove cache and checkpointer behavior.
  return database as unknown as DatabaseInternals;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error('Condition was not met before timeout');
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'ophinion-database-'));
  databasePath = join(directory, 'daemon.db');
});

afterEach(async () => {
  await closeAll();
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('opening the daemon database', () => {
  test('creates private files in WAL mode with full-sync pragmas and keeps rows across reopen', async () => {
    const nestedPath = join(directory, 'state', 'daemon.db');
    const database = await openDaemonDatabase({ path: nestedPath, modules: [notesV1] });
    opened.push(database);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'kept'));

    expect((await stat(join(directory, 'state'))).mode & 0o777).toBe(0o700);
    expect((await stat(nestedPath)).mode & 0o777).toBe(0o600);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${nestedPath}${suffix}`;
      if (existsSync(sidecar)) expect((await stat(sidecar)).mode & 0o777).toBe(0o600);
    }

    const pragmas = database.read((sql) => ({
      journal: sql.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode,
      foreignKeys: sql.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys,
      synchronous: sql.get<{ synchronous: number }>('PRAGMA synchronous')?.synchronous,
      checkpointFullfsync: sql.get<{ checkpoint_fullfsync: number }>('PRAGMA checkpoint_fullfsync')
        ?.checkpoint_fullfsync,
      tempStore: sql.get<{ temp_store: number }>('PRAGMA temp_store')?.temp_store,
      busyTimeout: sql.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout,
      secureDelete: sql.get<{ secure_delete: number }>('PRAGMA secure_delete')?.secure_delete,
      autoVacuum: sql.get<{ auto_vacuum: number }>('PRAGMA auto_vacuum')?.auto_vacuum,
      journalSizeLimit: sql.get<{ journal_size_limit: number }>('PRAGMA journal_size_limit')
        ?.journal_size_limit,
      walAuto: sql.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')
        ?.wal_autocheckpoint,
    }));
    expect(pragmas).toEqual({
      journal: 'wal',
      foreignKeys: 1,
      synchronous: 2,
      checkpointFullfsync: 1,
      tempStore: 2,
      busyTimeout: 5000,
      secureDelete: 1,
      autoVacuum: 2,
      journalSizeLimit: 64 * 1024 * 1024,
      walAuto: 10000,
    });
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 1, min_reader_version: 1 },
    ]);

    database.close();
    const reopened = await openDaemonDatabase({ path: nestedPath, modules: [notesV1] });
    opened.push(reopened);
    expect(reopened.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'kept' },
    ]);
    expect(schemaVersions(reopened)).toEqual([
      { module: 'notes', version: 1, min_reader_version: 1 },
    ]);
    expect(await backupFiles()).toEqual([]);
  });

  test('bounds the prepared statement cache and rejects invalid options', async () => {
    const database = await open([notesV1], { maxCachedStatements: 2 });
    for (let index = 0; index < 300; index += 1) {
      expect(
        database.read((sql) => sql.get<{ value: number }>(`SELECT ${index} AS value`)),
      ).toEqual({ value: index });
    }
    const entries = databaseInternals(database).cache.entries;
    expect(entries.size).toBe(2);
    expect([...entries.keys()]).toEqual(['SELECT 298 AS value', 'SELECT 299 AS value']);
    await expect(
      openDaemonDatabase({ path: ':memory:', modules: [notesV1], maxCachedStatements: -1 }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      openDaemonDatabase({
        path: ':memory:',
        modules: [notesV1, notesV1],
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      openDaemonDatabase({
        path: ':memory:',
        modules: [{ name: 'Bad Name', migrations: notesV1.migrations }],
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

describe('transactions and reads', () => {
  test('rolls back failed writes, nests savepoints and exposes read-in-write rows', async () => {
    const database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'seed'));

    expect(() =>
      database.write((sql) => {
        sql.run('INSERT INTO notes_items (text) VALUES (?)', 'rolled-back');
        throw new Error('write failed');
      }),
    ).toThrow('write failed');
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'seed' },
    ]);

    const visible = database.write((sql) => {
      sql.run('INSERT INTO notes_items (text) VALUES (?)', 'outer');
      try {
        database.write((inner) => {
          inner.run('INSERT INTO notes_items (text) VALUES (?)', 'inner-rolled-back');
          throw new Error('inner failed');
        });
      } catch {
        // The outer transaction continues after a failed nested savepoint.
      }
      const texts = sql
        .all<{ text: string }>('SELECT text FROM notes_items ORDER BY id')
        .map((row) => row.text);
      const seenInRead = database.read((read) =>
        read.all<{ text: string }>('SELECT text FROM notes_items ORDER BY id'),
      );
      expect(seenInRead.map((row) => row.text)).toEqual(['seed', 'outer']);
      return texts;
    });
    expect(visible).toEqual(['seed', 'outer']);
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items ORDER BY id'))).toEqual([
      { text: 'seed' },
      { text: 'outer' },
    ]);
  });

  test('rejects writes inside reads, async callbacks, expired handles and closed access', async () => {
    const database = await open([notesV1]);
    expect(() =>
      database.read((read) => {
        database.write((write) => write.run('INSERT INTO notes_items (text) VALUES (?)', 'no'));
        return read.all('SELECT text FROM notes_items');
      }),
    ).toThrow(DatabaseTransactionError);

    let leaked: Parameters<Parameters<DaemonDatabase['read']>[0]>[0] | undefined;
    database.read((read) => {
      leaked = read;
      return read.get('SELECT count(*) AS count FROM notes_items');
    });
    expect(() => leaked?.get('SELECT count(*) AS count FROM notes_items')).toThrow(
      DatabaseTransactionError,
    );

    expect(() =>
      database.write((sql) => {
        sql.run('INSERT INTO notes_items (text) VALUES (?)', 'async');
        return Promise.resolve('not synchronous') as unknown as string;
      }),
    ).toThrow(DatabaseTransactionError);
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([]);

    database.close();
    expect(database.isClosed).toBe(true);
    expect(() => database.read((sql) => sql.get('SELECT 1'))).toThrow(DatabaseClosedError);
    expect(() => database.write((sql) => sql.run('DELETE FROM notes_items'))).toThrow(
      DatabaseClosedError,
    );
    expect(() => database.close()).not.toThrow();
  });
});

describe('schema modules and migrations', () => {
  test('applies migrations once, upgrades additively and preserves rows', async () => {
    let database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'before-upgrade'));
    database.close();

    database = await open([notesV1]);
    expect(await backupFiles()).toEqual([]);
    database.close();

    database = await open([notesV2]);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 2, min_reader_version: 1 },
    ]);
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'before-upgrade' },
    ]);
    expect(database.read((sql) => sql.all('SELECT label FROM notes_tags'))).toEqual([]);
    expect(await backupFiles()).toHaveLength(1);
    database.close();

    database = await open([notesV2]);
    expect(await backupFiles()).toHaveLength(1);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 2, min_reader_version: 1 },
    ]);
  });

  test('records breaking minimum-reader versions and refuses too-new schemas untouched', async () => {
    const database = await open([notesBreakingV3]);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 3, min_reader_version: 3 },
    ]);
    database.close();

    const before = await readFile(databasePath);
    await expect(open([notesV2])).rejects.toMatchObject({
      name: 'DatabaseSchemaTooNewError',
      module: 'notes',
      requiredVersion: 3,
      knownVersion: 2,
    });
    await expect(open([notesV2])).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);
    expect(await readFile(databasePath)).toEqual(before);
  });

  test('opens an additive newer schema under an older module definition without rerunning migrations', async () => {
    let database = await open([notesAdditiveV4]);
    const updatedAt = database.read((sql) =>
      sql.get("SELECT updated_at FROM schema_versions WHERE module = 'notes'"),
    );
    database.write((sql) =>
      sql.run('INSERT INTO notes_items (text, pinned) VALUES (?, ?)', 'newer', 1),
    );
    database.close();
    const backupsAfterUpgrade = await backupFiles();

    database = await open([notesBreakingV3]);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 4, min_reader_version: 3 },
    ]);
    expect(
      database.read((sql) =>
        sql.get("SELECT updated_at FROM schema_versions WHERE module = 'notes'"),
      ),
    ).toEqual(updatedAt);
    expect(await backupFiles()).toEqual(backupsAfterUpgrade);
    expect(database.read((sql) => sql.all('SELECT text, pinned FROM notes_items'))).toEqual([
      { text: 'newer', pinned: 1 },
    ]);
  });

  test('treats a stored version above known as current when minimum-reader is within known', async () => {
    let database = await open([notesBreakingV3]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'future'));
    database.close();
    const raw = new DatabaseSync(databasePath);
    let updatedAt: unknown;
    try {
      raw.prepare("UPDATE schema_versions SET version = 7 WHERE module = 'notes'").run();
      updatedAt = raw
        .prepare("SELECT updated_at FROM schema_versions WHERE module = 'notes'")
        .get();
    } finally {
      raw.close();
    }

    database = await open([notesBreakingV3]);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 7, min_reader_version: 3 },
    ]);
    expect(
      database.read((sql) =>
        sql.get("SELECT updated_at FROM schema_versions WHERE module = 'notes'"),
      ),
    ).toEqual(updatedAt);
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'future' },
    ]);
  });

  test('ignores schema records for modules the daemon does not register', async () => {
    const database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'kept'));
    database.close();
    const raw = new DatabaseSync(databasePath);
    try {
      raw
        .prepare(
          'INSERT INTO schema_versions (module, version, min_reader_version, updated_at) ' +
            'VALUES (?, ?, ?, ?)',
        )
        .run('other_module', 100, 99, '2026-01-01T00:00:00.000Z');
    } finally {
      raw.close();
    }

    const reopened = await open([notesV1]);
    expect(schemaVersions(reopened)).toEqual([
      { module: 'notes', version: 1, min_reader_version: 1 },
      { module: 'other_module', version: 100, min_reader_version: 99 },
    ]);
    expect(
      reopened.read((sql) =>
        sql.all(
          'SELECT module, version, min_reader_version, updated_at FROM schema_versions ' +
            "WHERE module = 'other_module'",
        ),
      ),
    ).toEqual([
      {
        module: 'other_module',
        version: 100,
        min_reader_version: 99,
        updated_at: '2026-01-01T00:00:00.000Z',
      },
    ]);
    expect(reopened.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'kept' },
    ]);
  });

  test('rolls back a failed migration and leaves the previous schema readable', async () => {
    let database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'still-here'));
    database.close();

    const brokenV2: SchemaModule = {
      name: 'notes',
      migrations: [
        ...notesV1.migrations,
        {
          up: (sql) => {
            sql.exec('CREATE TABLE notes_partial (id INTEGER PRIMARY KEY)');
            throw new Error('migration exploded');
          },
        },
      ],
    };
    await expect(open([brokenV2])).rejects.toBeInstanceOf(DatabaseMigrationError);

    database = await open([notesV1]);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 1, min_reader_version: 1 },
    ]);
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'still-here' },
    ]);
    expect(
      database.read((sql) =>
        sql.all("SELECT name FROM sqlite_master WHERE name = 'notes_partial'"),
      ),
    ).toEqual([]);
  });

  test('rejects malformed schema metadata and unreadable database files safely', async () => {
    const malformedCases: ReadonlyArray<{
      readonly name: string;
      readonly mutate: (raw: DatabaseSync) => void;
    }> = [
      {
        name: 'non-integer version',
        mutate: (raw) => {
          raw.exec("UPDATE schema_versions SET version = 1.5 WHERE module = 'notes'");
        },
      },
      {
        name: 'minimum-reader version above version',
        mutate: (raw) => {
          raw.exec("UPDATE schema_versions SET min_reader_version = 9 WHERE module = 'notes'");
        },
      },
      {
        name: 'out-of-range version',
        mutate: (raw) => {
          raw.exec(
            'UPDATE schema_versions SET version = 0, min_reader_version = 0 ' +
              "WHERE module = 'notes'",
          );
        },
      },
      {
        name: 'malformed unknown module record',
        mutate: (raw) => {
          raw.exec(
            'INSERT INTO schema_versions (module, version, min_reader_version, updated_at) ' +
              "VALUES ('other_module', 1.5, 1, '2026-01-01T00:00:00.000Z')",
          );
        },
      },
      {
        name: 'duplicate module rows',
        mutate: (raw) => {
          raw.exec('DROP TABLE schema_versions');
          raw.exec(
            'CREATE TABLE schema_versions (module TEXT NOT NULL, version INTEGER NOT NULL, ' +
              'min_reader_version INTEGER NOT NULL, updated_at TEXT NOT NULL)',
          );
          const insert = raw.prepare(
            'INSERT INTO schema_versions (module, version, min_reader_version, updated_at) ' +
              "VALUES ('notes', 1, 1, '2026-01-01T00:00:00.000Z')",
          );
          insert.run();
          insert.run();
        },
      },
    ];
    for (const [index, malformed] of malformedCases.entries()) {
      const path = join(directory, `malformed-${index}.db`);
      await (await openDaemonDatabase({ path, modules: [notesV1] })).close();
      const raw = new DatabaseSync(path);
      let metadata: unknown;
      try {
        malformed.mutate(raw);
        metadata = raw
          .prepare('SELECT module, version, min_reader_version, updated_at FROM schema_versions')
          .all();
      } finally {
        raw.close();
      }
      await expect(
        openDaemonDatabase({ path, modules: [notesV1] }),
        malformed.name,
      ).rejects.toBeInstanceOf(DatabaseOpenError);
      const verifyRaw = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          verifyRaw
            .prepare('SELECT module, version, min_reader_version, updated_at FROM schema_versions')
            .all(),
          malformed.name,
        ).toEqual(metadata);
      } finally {
        verifyRaw.close();
      }
    }

    const corruptPath = join(directory, 'corrupt.db');
    const corruptBytes = 'this is not an sqlite database';
    await writeFile(corruptPath, corruptBytes);
    await expect(
      openDaemonDatabase({ path: corruptPath, modules: [notesV1] }),
    ).rejects.toBeInstanceOf(DatabaseOpenError);
    expect(await readFile(corruptPath, 'utf8')).toBe(corruptBytes);
  });
});

describe('pre-upgrade backups', () => {
  test('creates a verified backup containing committed rows before migrating', async () => {
    let database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'before'));
    database.close();

    database = await open([notesV2]);
    const backups = await backupFiles();
    expect(backups).toHaveLength(1);
    const backupPath = join(directory, 'pre-upgrade', backups[0] ?? '');
    expect((await stat(backupPath)).mode & 0o777).toBe(0o600);
    await expect(verifyDatabaseIntegrity(backupPath)).resolves.toBeUndefined();

    const raw = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(raw.prepare('SELECT text FROM notes_items').all()).toEqual([{ text: 'before' }]);
      expect(
        raw.prepare("SELECT version FROM schema_versions WHERE module = 'notes'").get(),
      ).toEqual({ version: 1 });
    } finally {
      raw.close();
    }
    database.close();
  });

  test('aborts migration when the backup cannot be created or verified', async () => {
    let database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'preserved'));
    database.close();
    const before = await readFile(databasePath);

    await writeFile(join(directory, 'pre-upgrade'), 'not a directory');
    await expect(open([notesV2])).rejects.toBeInstanceOf(DatabaseBackupError);
    expect(await readFile(databasePath)).toEqual(before);

    const corruptBackup = join(directory, 'corrupt-backup.db');
    await writeFile(corruptBackup, 'not a database');
    await expect(verifyDatabaseIntegrity(corruptBackup)).rejects.toBeInstanceOf(
      DatabaseBackupError,
    );

    database = await open([notesV1]);
    expect(schemaVersions(database)).toEqual([
      { module: 'notes', version: 1, min_reader_version: 1 },
    ]);
    expect(database.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'preserved' },
    ]);
  });
});

describe('recovery and checkpointing', () => {
  test('recovers committed data and discards uncommitted work from WAL state', async () => {
    const database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'committed'));
    const walPath = `${databasePath}-wal`;
    expect(existsSync(walPath)).toBe(true);

    const crashCommittedPath = join(directory, 'crash-committed.db');
    copyFileSync(databasePath, crashCommittedPath);
    copyFileSync(walPath, `${crashCommittedPath}-wal`);
    const crashCommitted = await openDaemonDatabase({
      path: crashCommittedPath,
      modules: [notesV1],
    });
    opened.push(crashCommitted);
    expect(crashCommitted.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'committed' },
    ]);

    const crashUncommittedPath = join(directory, 'crash-uncommitted.db');
    expect(() =>
      database.write((sql) => {
        sql.run('INSERT INTO notes_items (text) VALUES (?)', 'uncommitted');
        copyFileSync(databasePath, crashUncommittedPath);
        copyFileSync(walPath, `${crashUncommittedPath}-wal`);
        throw new Error('simulated crash before commit');
      }),
    ).toThrow('simulated crash before commit');
    const crashUncommitted = await openDaemonDatabase({
      path: crashUncommittedPath,
      modules: [notesV1],
    });
    opened.push(crashUncommitted);
    expect(crashUncommitted.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'committed' },
    ]);
  });

  test('checkpoints the WAL on close and keeps committed rows after reopen', async () => {
    const database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'closed'));
    database.close();

    const walPath = `${databasePath}-wal`;
    if (existsSync(walPath)) expect((await stat(walPath)).size).toBe(0);

    const reopened = await open([notesV1]);
    expect(reopened.read((sql) => sql.all('SELECT text FROM notes_items'))).toEqual([
      { text: 'closed' },
    ]);
  });
});

describe('statement cache bounds', () => {
  test('bypasses the cache for large string and buffer parameters', async () => {
    const database = await open([notesV1]);
    const entries = databaseInternals(database).cache.entries;
    const textSql = 'SELECT length(?) AS len';
    const multibyteSql = 'SELECT length(CAST(? AS BLOB)) AS bytes';
    const blobSql = 'SELECT length(?) AS blob_len';
    const largeText = 'a'.repeat(65_537);
    const multibyteText = 'é'.repeat(40_000);
    const largeBuffer = new Uint8Array(65_537);

    const results = database.read((sql) => ({
      small: sql.get<{ len: number }>(textSql, 'small')?.len,
      large: sql.get<{ len: number }>(textSql, largeText)?.len,
      largeAgain: sql.get<{ len: number }>(textSql, largeText)?.len,
      multibyte: sql.get<{ bytes: number }>(multibyteSql, multibyteText)?.bytes,
      blob: sql.get<{ blob_len: number }>(blobSql, largeBuffer)?.blob_len,
      blobAgain: sql.get<{ blob_len: number }>(blobSql, largeBuffer)?.blob_len,
    }));

    expect(results).toEqual({
      small: 5,
      large: 65_537,
      largeAgain: 65_537,
      multibyte: 80_000,
      blob: 65_537,
      blobAgain: 65_537,
    });
    expect(entries.has(multibyteSql)).toBe(false);
    expect(entries.has(blobSql)).toBe(false);
  });

  test('keeps cached statements separate from an open iteration with the same SQL', async () => {
    const database = await open([notesV2]);
    database.write((sql) => {
      sql.run('INSERT INTO notes_items (text) VALUES (?)', 'one');
      sql.run('INSERT INTO notes_items (text) VALUES (?)', 'two');
    });
    const sqlText = 'SELECT text FROM notes_items ORDER BY id';
    database.write((sql) => {
      expect(sql.all<{ text: string }>(sqlText)).toEqual([{ text: 'one' }, { text: 'two' }]);
      const iterator = sql.iterate<{ text: string }>(sqlText);
      expect(iterator.next()).toEqual({ done: false, value: { text: 'one' } });
      expect(sql.get<{ text: string }>(sqlText)).toEqual({ text: 'one' });
      expect(sql.all<{ text: string }>(sqlText)).toEqual([{ text: 'one' }, { text: 'two' }]);
      expect(sql.run('INSERT INTO notes_tags (label) VALUES (?)', 'tag').changes).toBe(1);
      const second = sql.iterate<{ text: string }>(sqlText);
      expect(second.next()).toEqual({ done: false, value: { text: 'one' } });
      expect(second.next()).toEqual({ done: false, value: { text: 'two' } });
      expect(second.next()).toEqual({ done: true, value: undefined });
      expect(iterator.next()).toEqual({ done: false, value: { text: 'two' } });
      expect(iterator.next()).toEqual({ done: true, value: undefined });
    });
    expect(database.read((sql) => sql.all('SELECT label FROM notes_tags'))).toEqual([
      { label: 'tag' },
    ]);
  });

  test('evicts cached statements on execution errors for get, all, run and iterate', async () => {
    const database = await open([notesV1]);
    const entries = databaseInternals(database).cache.entries;
    const selectSql = 'SELECT json(?) AS value';
    database.read((sql) => {
      expect(sql.get<{ value: string }>(selectSql, '{"ok":1}')?.value).toBe('{"ok":1}');
      expect(entries.has(selectSql)).toBe(true);
      expect(() => sql.get(selectSql, 'not-json')).toThrow();
      expect(entries.has(selectSql)).toBe(false);
      expect(sql.get<{ value: string }>(selectSql, '{"ok":2}')?.value).toBe('{"ok":2}');

      expect(sql.all<{ value: string }>(selectSql, '{"ok":3}')).toEqual([{ value: '{"ok":3}' }]);
      expect(entries.has(selectSql)).toBe(true);
      expect(() => sql.all(selectSql, 'not-json')).toThrow();
      expect(entries.has(selectSql)).toBe(false);
      expect(sql.all<{ value: string }>(selectSql, '{"ok":4}')).toEqual([{ value: '{"ok":4}' }]);

      expect(sql.get<{ value: string }>(selectSql, '{"ok":5}')?.value).toBe('{"ok":5}');
      expect(entries.has(selectSql)).toBe(true);
      const iterator = sql.iterate(selectSql, 'not-json');
      expect(() => iterator.next()).toThrow();
      expect(entries.has(selectSql)).toBe(false);
      expect(sql.get<{ value: string }>(selectSql, '{"ok":6}')?.value).toBe('{"ok":6}');
    });

    const runSql = 'INSERT INTO notes_items (id, text) VALUES (?, json(?))';
    database.write((sql) => {
      expect(sql.run(runSql, 1, '{"ok":true}').changes).toBe(1);
      expect(entries.has(runSql)).toBe(true);
      expect(() => sql.run(runSql, 2, 'not-json')).toThrow();
      expect(entries.has(runSql)).toBe(false);
      expect(sql.run(runSql, 3, '{"ok":false}').changes).toBe(1);
    });
    expect(database.read((sql) => sql.all('SELECT id FROM notes_items ORDER BY id'))).toEqual([
      { id: 1 },
      { id: 3 },
    ]);
  });
});

describe('lazy runtime loading', () => {
  test('imports without loading node:sqlite and reports a missing runtime as an open error', async () => {
    vi.resetModules();
    const sqliteFactory = vi.fn(() => {
      throw new Error('node:sqlite unavailable in test');
    });
    vi.doMock('node:sqlite', sqliteFactory);
    try {
      const module = await import('./index.js');
      expect(sqliteFactory).not.toHaveBeenCalled();
      expect(typeof module.openDaemonDatabase).toBe('function');
      const error: unknown = await module
        .openDaemonDatabase({ path: ':memory:', modules: [] })
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(module.DatabaseOpenError);
      expect((error as Error).message).toMatch(/Node\.js/);
      expect((error as Error).message).toMatch(/node:sqlite/);
      expect(sqliteFactory).toHaveBeenCalled();
    } finally {
      vi.doUnmock('node:sqlite');
      vi.resetModules();
    }
  });

  test('rejects a node:sqlite runtime without transaction-state support', async () => {
    vi.resetModules();
    class IncompleteDatabase {
      close(): void {}
    }
    const sqliteFactory = vi.fn(() => ({
      DatabaseSync: IncompleteDatabase,
      backup: vi.fn(),
    }));
    vi.doMock('node:sqlite', sqliteFactory);
    try {
      const module = await import('./index.js');
      const error: unknown = await module
        .openDaemonDatabase({ path: ':memory:', modules: [] })
        .catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(module.DatabaseOpenError);
      expect(error).toMatchObject({ code: 'open', name: 'DatabaseOpenError' });
      expect((error as Error).message).toMatch(/Node\.js.*node:sqlite/s);
    } finally {
      vi.doUnmock('node:sqlite');
      vi.resetModules();
    }
  });
});

describe('private file permissions and backups', () => {
  test('creates new database files owner-only under a permissive umask', async () => {
    // Intentionally permissive umask to prove private modes are set explicitly.
    // eslint-disable-next-line sonarjs/file-permissions
    const previousUmask = process.umask(0);
    try {
      const nestedDirectory = join(directory, 'private', 'state');
      const nestedPath = join(nestedDirectory, 'daemon.db');
      const database = await openDaemonDatabase({ path: nestedPath, modules: [notesV1] });
      opened.push(database);
      database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'private'));

      expect((await stat(nestedDirectory)).mode & 0o777).toBe(0o700);
      expect((await stat(nestedPath)).mode & 0o777).toBe(0o600);
      for (const suffix of ['-wal', '-shm']) {
        const sidecar = `${nestedPath}${suffix}`;
        if (existsSync(sidecar)) expect((await stat(sidecar)).mode & 0o777).toBe(0o600);
      }
    } finally {
      process.umask(previousUmask);
    }
  });

  test('tightens existing database and sidecars before schema checks leave bytes unchanged', async () => {
    const looseFileMode = 0o644;
    const database = await open([notesBreakingV3]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'v3'));
    const sidecars = [`${databasePath}-wal`, `${databasePath}-shm`].filter((path) =>
      existsSync(path),
    );
    expect(sidecars.length).toBeGreaterThan(0);
    for (const path of [databasePath, ...sidecars]) await chmod(path, looseFileMode);
    const before = await readFile(databasePath);

    await expect(
      openDaemonDatabase({ path: databasePath, modules: [notesV1] }),
    ).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);

    expect(await readFile(databasePath)).toEqual(before);
    expect((await stat(databasePath)).mode & 0o777).toBe(0o600);
    for (const path of sidecars) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    database.close();
  });

  test('tightens the backup directory and creates backup files owner-only under a permissive umask', async () => {
    let database = await open([notesV1]);
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'before-backup'));
    database.close();
    const looseDirectoryMode = 0o755;
    const backupDirectory = join(directory, 'pre-upgrade');
    await mkdir(backupDirectory, { recursive: true, mode: looseDirectoryMode });
    await chmod(backupDirectory, looseDirectoryMode);
    // Intentionally permissive umask to prove private modes are set explicitly.
    // eslint-disable-next-line sonarjs/file-permissions
    const previousUmask = process.umask(0);
    try {
      database = await open([notesV2]);
      expect((await stat(backupDirectory)).mode & 0o777).toBe(0o700);
      const backups = await backupFiles();
      expect(backups).toHaveLength(1);
      const backupPath = join(backupDirectory, backups[0] ?? '');
      expect((await stat(backupPath)).mode & 0o777).toBe(0o600);
      await expect(verifyDatabaseIntegrity(backupPath)).resolves.toBeUndefined();
      database.close();
    } finally {
      process.umask(previousUmask);
    }
  });
});

describe('close failure classification', () => {
  test('reports connection close failures as close errors and keeps the handle closed', async () => {
    const database = await open([notesV1]);
    const internals = databaseInternals(database);
    const originalClose = internals.connection.close.bind(internals.connection);
    internals.connection.close = () => {
      throw new Error('close exploded');
    };

    let failure: unknown;
    try {
      database.close();
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(DatabaseCloseError);
    expect(failure).toMatchObject({ code: 'close', name: 'DatabaseCloseError' });
    expect((failure as Error).message).not.toMatch(/Cannot open/);
    expect(database.isClosed).toBe(true);
    expect(() => database.read((sql) => sql.get('SELECT 1'))).toThrow(DatabaseClosedError);
    expect(() => database.write((sql) => sql.run('DELETE FROM notes_items'))).toThrow(
      DatabaseClosedError,
    );
    expect(() => database.close()).not.toThrow();
    internals.connection.close = originalClose;
    originalClose();
  });
});

describe('background WAL checkpointing', () => {
  test('starts a passive checkpoint worker after the first committed write and stops it on close', async () => {
    const warnings: string[] = [];
    const database = await open([notesV1], {
      onWarning: (message) => warnings.push(message),
    });
    const internals = databaseInternals(database);
    expect(internals.checkpointer.kind).toBe('pending');
    database.read((sql) => sql.get('SELECT 1'));
    expect(internals.checkpointer.kind).toBe('pending');

    const before = (await stat(databasePath)).size;
    database.write((sql) => {
      const insert = 'INSERT INTO notes_items (text) VALUES (?)';
      for (let index = 0; index < 80; index += 1) {
        sql.run(insert, `row-${index}-${'x'.repeat(80)}`);
      }
    });
    expect(internals.checkpointer.kind).toBe('worker');
    // The worker checkpoints on the platform clock with a one-second interval.
    await waitFor(async () => (await stat(databasePath)).size > before);
    expect(warnings).toEqual([]);

    const pragmas = database.read((sql) => ({
      journalSizeLimit: sql.get<{ journal_size_limit: number }>('PRAGMA journal_size_limit')
        ?.journal_size_limit,
      walAuto: sql.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')
        ?.wal_autocheckpoint,
    }));
    expect(pragmas).toEqual({
      journalSizeLimit: 64 * 1024 * 1024,
      walAuto: 10000,
    });

    const started = Date.now();
    database.close();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(internals.checkpointer.kind).toBe('none');
    const walPath = `${databasePath}-wal`;
    if (existsSync(walPath)) expect((await stat(walPath)).size).toBe(0);
  });

  test('falls back to on-thread autocheckpointing when the worker exits and swallows reporter failures', async () => {
    const warnings: string[] = [];
    const database = await open([notesV1], {
      onWarning: (message) => {
        warnings.push(message);
        throw new Error('warning callback failed');
      },
    });
    database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'fallback'));
    const internals = databaseInternals(database);
    expect(internals.checkpointer.kind).toBe('worker');
    await internals.checkpointer.worker?.worker.terminate();
    await waitFor(() => internals.checkpointer.kind === 'on_thread');
    expect(warnings.some((message) => message.includes('checkpointer'))).toBe(true);
    const walAuto = database.read(
      (sql) =>
        sql.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')?.wal_autocheckpoint,
    );
    expect(walAuto).toBe(1000);
    expect(() =>
      database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'after')),
    ).not.toThrow();
    expect(() => database.close()).not.toThrow();
  });

  test('falls back to on-thread autocheckpointing when the worker cannot start', async () => {
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({
      Worker: class {
        constructor() {
          throw new Error('worker threads unavailable');
        }
      },
    }));
    try {
      const module = await import('./index.js');
      const warnings: string[] = [];
      const database = await module.openDaemonDatabase({
        path: databasePath,
        modules: [notesV1],
        onWarning: (message) => warnings.push(message),
      });
      opened.push(database);
      database.write((sql) => sql.run('INSERT INTO notes_items (text) VALUES (?)', 'no-worker'));
      const walAuto = database.read(
        (sql) =>
          sql.get<{ wal_autocheckpoint: number }>('PRAGMA wal_autocheckpoint')?.wal_autocheckpoint,
      );
      expect(walAuto).toBe(1000);
      expect(warnings.some((message) => message.includes('checkpointer'))).toBe(true);
      database.close();
    } finally {
      vi.doUnmock('node:worker_threads');
      vi.resetModules();
    }
  });
});
