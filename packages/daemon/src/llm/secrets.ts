import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { LLM_SECRET_VALUE_MAX_LENGTH } from '@ophinion/protocol/llm/descriptor';
import { redactSecretsWithMarker } from './errors.js';

export type ErrorReporter = (error: unknown, context: string) => void;

/** Minimal filesystem seam used by the daemon-owned stores. */
export interface FileSystemPort {
  mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<void>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { mode?: number }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
  stat(path: string): Promise<{ mode: number; size?: number }>;
  unlink(path: string): Promise<void>;
}

export function createNodeFileSystem(): FileSystemPort {
  return {
    mkdir: async (path, options) => {
      await mkdir(path, options);
    },
    readFile: (path, encoding) => readFile(path, encoding),
    writeFile: async (path, data, options) => {
      await writeFile(path, data, options);
    },
    rename: (oldPath, newPath) => rename(oldPath, newPath),
    chmod: (path, mode) => chmod(path, mode),
    stat: async (path) => {
      const metadata = await stat(path);
      return { mode: metadata.mode, size: metadata.size };
    },
    unlink: (path) => unlink(path),
  };
}

export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code: unknown = error.code;
  return typeof code === 'string' ? code : undefined;
}

export function isNotFoundError(error: unknown): boolean {
  return errorCodeOf(error) === 'ENOENT';
}

export interface AtomicWriteOptions {
  mode: number;
  errorReporter?: ErrorReporter;
}

/**
 * Writes a file through a sibling temp file, then renames it into place so a crash or a
 * failed write never leaves a partially written file at the destination.
 */
export async function atomicWriteText(
  fs: FileSystemPort,
  filePath: string,
  content: string,
  options: AtomicWriteOptions,
): Promise<void> {
  await fs.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, content, { mode: options.mode });
    await fs.chmod(tempPath, options.mode);
    await fs.rename(tempPath, filePath);
    await fs.chmod(filePath, options.mode);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch (cleanupError) {
      if (!isNotFoundError(cleanupError)) {
        options.errorReporter?.(cleanupError, 'atomic-write:cleanup');
      }
    }
    throw error;
  }
}

const SECRETS_FILE_VERSION = 1;
const MAX_SECRETS = 512;
const MAX_SECRET_KEY_LENGTH = 256;
export const REDACTED_SECRET = '[REDACTED]';

export type SecretStoreErrorCode =
  | 'disabled'
  | 'invalid_key'
  | 'invalid_value'
  | 'too_large'
  | 'not_loaded'
  | 'read_failed'
  | 'write_failed'
  | 'invalid_file';

export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;

  constructor(code: SecretStoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SecretStoreError';
    this.code = code;
  }
}

export interface SecretStoreOptions {
  dataDir: string;
  fs?: FileSystemPort;
  errorReporter?: ErrorReporter;
  maxEntries?: number;
  /** Subfolder under the data dir; defaults to `llm`. */
  directoryName?: string;
  fileName?: string;
}

interface SecretsDocument {
  version: typeof SECRETS_FILE_VERSION;
  secrets: Record<string, string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertValidKey(key: string): void {
  if (
    key.length === 0 ||
    key.length > MAX_SECRET_KEY_LENGTH ||
    key.includes('\u0000') ||
    key.trim().length === 0
  ) {
    throw new SecretStoreError('invalid_key', 'Secret key is missing or malformed');
  }
}

function assertValidValue(value: string): void {
  if (value.length > LLM_SECRET_VALUE_MAX_LENGTH) {
    throw new SecretStoreError(
      'invalid_value',
      `Secret value exceeds ${LLM_SECRET_VALUE_MAX_LENGTH} characters`,
    );
  }
}

function parseSecretsDocument(text: string, maxEntries: number): Map<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new SecretStoreError('invalid_file', 'Secret store file is not valid JSON', {
      cause: error,
    });
  }
  if (!isPlainRecord(parsed) || parsed.version !== SECRETS_FILE_VERSION) {
    throw new SecretStoreError('invalid_file', 'Secret store file has an unsupported shape');
  }
  if (!isPlainRecord(parsed.secrets)) {
    throw new SecretStoreError('invalid_file', 'Secret store file is missing the secrets map');
  }
  const entries = Object.entries(parsed.secrets);
  if (entries.length > maxEntries) {
    throw new SecretStoreError('invalid_file', 'Secret store file exceeds the entry limit');
  }
  const secrets = new Map<string, string>();
  for (const [key, value] of entries) {
    if (typeof value !== 'string' || key.length === 0 || key.length > MAX_SECRET_KEY_LENGTH) {
      throw new SecretStoreError('invalid_file', 'Secret store file contains an invalid entry');
    }
    if (value.length > LLM_SECRET_VALUE_MAX_LENGTH) {
      throw new SecretStoreError('invalid_file', 'Secret store file contains an oversized value');
    }
    secrets.set(key, value);
  }
  return secrets;
}

export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function serializeSecrets(secrets: ReadonlyMap<string, string>): string {
  const sorted = [...secrets.entries()].sort(([a], [b]) => compareStrings(a, b));
  const document: SecretsDocument = {
    version: SECRETS_FILE_VERSION,
    secrets: Object.fromEntries(sorted),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * File-backed secret values kept separate from provider/tool configuration.
 * The file is written atomically with mode 0600 and is never served when its permissions
 * allow group or world access.
 */
export class SecretStore {
  private readonly fs: FileSystemPort;
  private readonly filePath: string;
  private readonly reportError: ErrorReporter;
  private readonly maxEntries: number;
  private secrets = new Map<string, string>();
  private loaded = false;
  private disabled = false;
  private disabledReason: string | null = null;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: SecretStoreOptions) {
    if (options.dataDir.trim().length === 0) {
      throw new SecretStoreError('invalid_file', 'Secret store data directory is required');
    }
    const maxEntries = options.maxEntries ?? MAX_SECRETS;
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('maxEntries must be a positive integer');
    }
    this.fs = options.fs ?? createNodeFileSystem();
    this.reportError = options.errorReporter ?? (() => undefined);
    this.maxEntries = maxEntries;
    this.filePath = join(
      options.dataDir,
      options.directoryName ?? 'llm',
      options.fileName ?? 'secrets.json',
    );
  }

  get path(): string {
    return this.filePath;
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  get disableReason(): string | null {
    return this.disabledReason;
  }

  get size(): number {
    return this.secrets.size;
  }

  /** Loads or reloads the store from disk. Permission violations disable the store instead. */
  async reload(): Promise<void> {
    await this.enqueue(async () => {
      await this.loadFromDisk();
    });
  }

  async get(key: string): Promise<string | null> {
    assertValidKey(key);
    await this.ensureLoaded();
    if (this.disabled) return null;
    return this.secrets.get(key) ?? null;
  }

  async has(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  /** Synchronous read for already-loaded stores used by sync validators. */
  getSync(key: string): string | null {
    assertValidKey(key);
    this.assertLoaded();
    if (this.disabled) return null;
    return this.secrets.get(key) ?? null;
  }

  hasSync(key: string): boolean {
    return this.getSync(key) !== null;
  }

  async set(key: string, value: string): Promise<void> {
    assertValidKey(key);
    assertValidValue(value);
    await this.ensureLoaded();
    await this.enqueue(async () => {
      this.assertWritable();
      const next = new Map(this.secrets);
      if (!next.has(key) && next.size >= this.maxEntries) {
        throw new SecretStoreError('too_large', 'Secret store entry limit reached');
      }
      next.set(key, value);
      await this.persist(next);
      this.secrets = next;
    });
  }

  async clear(key: string): Promise<void> {
    assertValidKey(key);
    await this.ensureLoaded();
    await this.enqueue(async () => {
      this.assertWritable();
      if (!this.secrets.has(key)) return;
      const next = new Map(this.secrets);
      next.delete(key);
      await this.persist(next);
      this.secrets = next;
    });
  }

  /** Presence-only view for the given keys; values never leave the store. */
  async presence(keys: readonly string[]): Promise<Record<string, boolean>> {
    if (keys.length > this.maxEntries) {
      throw new SecretStoreError('too_large', 'Secret presence request exceeds the key limit');
    }
    await this.ensureLoaded();
    const present: Record<string, boolean> = {};
    for (const key of keys) {
      present[key] = !this.disabled && this.secrets.has(key);
    }
    return present;
  }

  presenceSync(keys: readonly string[]): Record<string, boolean> {
    this.assertLoaded();
    if (keys.length > this.maxEntries) {
      throw new SecretStoreError('too_large', 'Secret presence request exceeds the key limit');
    }
    const present: Record<string, boolean> = {};
    for (const key of keys) {
      present[key] = !this.disabled && this.secrets.has(key);
    }
    return present;
  }

  /** All stored keys mapped to `true`; never exposes values. */
  presenceAll(): Record<string, boolean> {
    const present: Record<string, boolean> = {};
    if (this.disabled) return present;
    for (const key of [...this.secrets.keys()].sort()) present[key] = true;
    return present;
  }

  /**
   * Snapshot of configured secret values for bounded stream-safe redaction holdback.
   * Values stay inside the daemon and are never logged or exposed through protocol responses.
   */
  redactionValuesSync(): readonly string[] {
    if (this.disabled || this.secrets.size === 0) return [];
    return [...this.secrets.values()].filter((value) => value.length > 0);
  }

  /** Replaces every configured secret value in a diagnostic string. */
  redact(text: string): string {
    if (text.length === 0 || this.secrets.size === 0) return text;
    return redactSecretsWithMarker(text, [...this.secrets.values()], REDACTED_SECRET);
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    await this.enqueue(async () => {
      if (this.loaded) return;
      await this.loadFromDisk();
    });
  }

  private assertLoaded(): void {
    if (!this.loaded) {
      throw new SecretStoreError('not_loaded', 'Secret store has not been loaded');
    }
  }

  private assertWritable(): void {
    if (this.disabled) {
      throw new SecretStoreError(
        'disabled',
        this.disabledReason ?? 'Secret store is disabled because its file is not secure',
      );
    }
  }

  private async loadFromDisk(): Promise<void> {
    let metadata: { mode: number };
    try {
      metadata = await this.fs.stat(this.filePath);
    } catch (error) {
      if (isNotFoundError(error)) {
        this.secrets = new Map();
        this.loaded = true;
        this.disabled = false;
        this.disabledReason = null;
        return;
      }
      this.reportError(error, 'secrets:stat');
      throw new SecretStoreError('read_failed', 'Failed to access the secret store file', {
        cause: error,
      });
    }

    const permissions = metadata.mode & 0o777;
    if ((permissions & 0o077) !== 0) {
      this.secrets = new Map();
      this.loaded = true;
      this.disabled = true;
      this.disabledReason = `Secret store file permissions ${permissions.toString(8)} allow non-owner access`;
      this.reportError(new Error(this.disabledReason), 'secrets:permissions');
      return;
    }

    let text: string;
    try {
      text = await this.fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      this.reportError(error, 'secrets:read');
      throw new SecretStoreError('read_failed', 'Failed to read the secret store file', {
        cause: error,
      });
    }

    try {
      const parsed = parseSecretsDocument(text, this.maxEntries);
      this.secrets = parsed;
      this.loaded = true;
      this.disabled = false;
      this.disabledReason = null;
    } catch (error) {
      this.secrets = new Map();
      this.loaded = true;
      this.disabled = true;
      this.disabledReason =
        error instanceof SecretStoreError ? error.message : 'Secret store file is invalid';
      this.reportError(error, 'secrets:parse');
      throw error;
    }
  }

  private async persist(next: ReadonlyMap<string, string>): Promise<void> {
    try {
      await atomicWriteText(this.fs, this.filePath, serializeSecrets(next), {
        mode: 0o600,
        errorReporter: this.reportError,
      });
    } catch (error) {
      this.reportError(error, 'secrets:write');
      throw new SecretStoreError('write_failed', 'Failed to persist secrets', { cause: error });
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(operation);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

export const WEB_SEARCH_SECRET_KEY = 'web:search';

export function providerSecretKey(configId: string, field: string): string {
  return `provider:${encodeURIComponent(configId)}:${encodeURIComponent(field)}`;
}

export function mcpSecretKey(serverId: string, key: string): string {
  return `mcp:${encodeURIComponent(serverId)}:${encodeURIComponent(key)}`;
}
