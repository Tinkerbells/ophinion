import { copyFileSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  DatabaseBackupError,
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
      walAuto: 1000,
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
    let database = await open([notesBreakingV3]);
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

    database = await open([notesBreakingV3]);
    database.close();

    const raw = new DatabaseSync(databasePath);
    try {
      raw.prepare("UPDATE schema_versions SET version = 7 WHERE module = 'notes'").run();
    } finally {
      raw.close();
    }
    const withFutureVersion = await readFile(databasePath);
    await expect(open([notesBreakingV3])).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);
    expect(await readFile(databasePath)).toEqual(withFutureVersion);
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
    await (await open([notesV1])).close();
    const raw = new DatabaseSync(databasePath);
    try {
      raw.prepare("UPDATE schema_versions SET min_reader_version = 9 WHERE module = 'notes'").run();
    } finally {
      raw.close();
    }
    await expect(open([notesV1])).rejects.toBeInstanceOf(DatabaseOpenError);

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
