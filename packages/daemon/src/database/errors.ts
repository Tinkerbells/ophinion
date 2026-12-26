export type DatabaseErrorCode =
  'open' | 'close' | 'closed' | 'schema_too_new' | 'migration' | 'backup' | 'transaction';

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'unknown database error';
}

export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;

  constructor(code: DatabaseErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DatabaseError';
    this.code = code;
  }
}

export class DatabaseOpenError extends DatabaseError {
  readonly path: string;

  constructor(path: string, cause: unknown) {
    super('open', `Cannot open the Ophinion database at ${path}: ${describeError(cause)}`, {
      cause,
    });
    this.name = 'DatabaseOpenError';
    this.path = path;
  }
}

export class DatabaseCloseError extends DatabaseError {
  readonly path: string;

  constructor(path: string, cause: unknown) {
    super('close', `Cannot close the Ophinion database at ${path}: ${describeError(cause)}`, {
      cause,
    });
    this.name = 'DatabaseCloseError';
    this.path = path;
  }
}

export class DatabaseClosedError extends DatabaseError {
  constructor() {
    super('closed', 'The Ophinion database is closed');
    this.name = 'DatabaseClosedError';
  }
}

export class DatabaseSchemaTooNewError extends DatabaseError {
  readonly path: string;
  readonly module: string;
  readonly requiredVersion: number;
  readonly knownVersion: number;

  constructor(path: string, module: string, requiredVersion: number, knownVersion: number) {
    super(
      'schema_too_new',
      `The Ophinion database at ${path} requires schema module '${module}' version ` +
        `${requiredVersion}, but this daemon knows version ${knownVersion}`,
    );
    this.name = 'DatabaseSchemaTooNewError';
    this.path = path;
    this.module = module;
    this.requiredVersion = requiredVersion;
    this.knownVersion = knownVersion;
  }
}

export class DatabaseMigrationError extends DatabaseError {
  readonly module: string | undefined;

  constructor(module: string | undefined, cause: unknown) {
    super(
      'migration',
      module === undefined
        ? `Database migration failed: ${describeError(cause)}`
        : `Database schema module '${module}' failed to migrate: ${describeError(cause)}`,
      { cause },
    );
    this.name = 'DatabaseMigrationError';
    this.module = module;
  }
}

export class DatabaseBackupError extends DatabaseError {
  constructor(message: string, options?: ErrorOptions) {
    super('backup', message, options);
    this.name = 'DatabaseBackupError';
  }
}

export class DatabaseTransactionError extends DatabaseError {
  constructor(message: string) {
    super('transaction', message);
    this.name = 'DatabaseTransactionError';
  }
}
