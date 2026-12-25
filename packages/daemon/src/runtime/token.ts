import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUNTIME_TOKEN_MAX_LENGTH } from '@ophinion/protocol/runtime';

const TOKEN_BYTES = 32;
const TOKEN_DIRECTORY = 'runtime';
const TOKEN_FILE = 'token';

export type RuntimeTokenErrorCode =
  'insecure_token_file' | 'invalid_token_file' | 'invalid_token' | 'token_write_failed';

/** Startup failure while loading or creating the local runtime token. Never includes the token. */
export class RuntimeTokenError extends Error {
  readonly code: RuntimeTokenErrorCode;

  constructor(code: RuntimeTokenErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeTokenError';
    this.code = code;
  }
}

export interface RuntimeTokenAuthenticator {
  /** Constant-time comparison against the SHA-256 digest of the configured token. */
  verify(candidate: unknown): boolean;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function hasGroupOrWorldAccess(mode: number): boolean {
  return (mode & 0o077) !== 0;
}

function hasUnsafePermissions(mode: number, platform: NodeJS.Platform): boolean {
  return platform !== 'win32' && hasGroupOrWorldAccess(mode);
}

export interface LoadRuntimeTokenOptions {
  readonly platform?: NodeJS.Platform;
}

function validateTokenValue(value: string): string {
  const token = value.trim();
  if (token.length === 0 || token.length > RUNTIME_TOKEN_MAX_LENGTH) {
    throw new RuntimeTokenError('invalid_token_file', 'Runtime token value is malformed');
  }
  return token;
}

/** Verifies a presented runtime token without retaining or exposing the raw value. */
export function createRuntimeTokenAuthenticator(token: string): RuntimeTokenAuthenticator {
  if (typeof token !== 'string' || token.length === 0) {
    throw new RuntimeTokenError('invalid_token', 'Runtime token is required');
  }
  if (token.length > RUNTIME_TOKEN_MAX_LENGTH) {
    throw new RuntimeTokenError('invalid_token', 'Runtime token exceeds the maximum length');
  }
  const expected = digest(token);
  return {
    verify(candidate) {
      if (
        typeof candidate !== 'string' ||
        candidate.length === 0 ||
        candidate.length > RUNTIME_TOKEN_MAX_LENGTH
      ) {
        return false;
      }
      const actual = digest(candidate);
      return timingSafeEqual(expected, actual);
    },
  };
}

async function readTokenFile(filePath: string, platform: NodeJS.Platform): Promise<string> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(filePath, flags);
  } catch (error) {
    throw new RuntimeTokenError('invalid_token_file', 'Runtime token file could not be read', {
      cause: error,
    });
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new RuntimeTokenError('invalid_token_file', 'Runtime token path is not a regular file');
    }
    if (hasUnsafePermissions(info.mode, platform)) {
      throw new RuntimeTokenError(
        'insecure_token_file',
        'Runtime token file permissions allow non-owner access',
      );
    }
    const text = await handle.readFile({ encoding: 'utf8' });
    return validateTokenValue(text);
  } catch (error) {
    if (error instanceof RuntimeTokenError) throw error;
    throw new RuntimeTokenError('invalid_token_file', 'Runtime token file could not be read', {
      cause: error,
    });
  } finally {
    await handle.close();
  }
}

async function ensureTokenDirectory(directory: string, platform: NodeJS.Platform): Promise<void> {
  let existing = false;
  try {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new RuntimeTokenError(
        'insecure_token_file',
        'Runtime token directory is not a regular directory',
      );
    }
    if (hasUnsafePermissions(info.mode, platform)) {
      throw new RuntimeTokenError(
        'insecure_token_file',
        'Runtime token directory permissions allow non-owner access',
      );
    }
    existing = true;
  } catch (error) {
    if (error instanceof RuntimeTokenError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RuntimeTokenError(
        'insecure_token_file',
        'Runtime token directory could not be accessed',
        { cause: error },
      );
    }
  }
  if (existing) return;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  } catch (error) {
    throw new RuntimeTokenError(
      'token_write_failed',
      'Runtime token directory could not be created',
      {
        cause: error,
      },
    );
  }
}

async function createTokenFile(filePath: string, platform: NodeJS.Platform): Promise<string> {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  try {
    await writeFile(filePath, token, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await chmod(filePath, 0o600);
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return readTokenFile(filePath, platform);
    }
    throw new RuntimeTokenError('token_write_failed', 'Runtime token file could not be created', {
      cause: error,
    });
  }
}

/**
 * Loads `<dataDir>/runtime/token` or creates one (32-byte base64url). The directory is 0700 and
 * the file 0600; a token file or directory accessible by group or others is rejected.
 */
export async function loadOrCreateRuntimeToken(
  dataDir: string,
  options: LoadRuntimeTokenOptions = {},
): Promise<string> {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new RuntimeTokenError('invalid_token', 'Runtime data directory is required');
  }
  const platform = options.platform ?? process.platform;
  const directory = join(dataDir, TOKEN_DIRECTORY);
  const filePath = join(directory, TOKEN_FILE);
  await ensureTokenDirectory(directory, platform);
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new RuntimeTokenError('invalid_token_file', 'Runtime token path is not a regular file');
    }
    if (hasUnsafePermissions(info.mode, platform)) {
      throw new RuntimeTokenError(
        'insecure_token_file',
        'Runtime token file permissions allow non-owner access',
      );
    }
    return await readTokenFile(filePath, platform);
  } catch (error) {
    if (error instanceof RuntimeTokenError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RuntimeTokenError('invalid_token_file', 'Runtime token file could not be read', {
        cause: error,
      });
    }
  }
  return createTokenFile(filePath, platform);
}
