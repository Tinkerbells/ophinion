// Per-task internal MCP bearer tokens. Tokens are 256 bits of CSPRNG output, returned only
// to the adapter that attaches the endpoint, stored only as SHA-256 digests and revoked on
// task end. Raw tokens are never persisted, logged or embedded in error messages.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { LLM_ID_MAX_LENGTH } from '@ophinion/protocol/llm';

export const TASK_MCP_TOKEN_BYTES = 32;
export const DEFAULT_MAX_ACTIVE_TASK_TOKENS = 4_096;
const MAX_TOKEN_INPUT_LENGTH = 256;
const TOKEN_COLLISION_ATTEMPTS = 4;

export type TokenRegistryErrorCode = 'invalid_request' | 'conflict' | 'too_large' | 'internal';

export class TokenRegistryError extends Error {
  readonly code: TokenRegistryErrorCode;

  constructor(code: TokenRegistryErrorCode, message: string) {
    super(message);
    this.name = 'TokenRegistryError';
    this.code = code;
  }
}

export type TokenRandomSource = (size: number) => Uint8Array;
export type TokenClock = () => number;

export interface TaskMcpTokenRegistryOptions {
  maxActiveTasks?: number;
  randomBytes?: TokenRandomSource;
  clock?: TokenClock;
}

export interface IssuedTaskMcpToken {
  taskId: string;
  token: string;
  createdAt: number;
}

interface TokenEntry {
  readonly hash: Buffer;
  readonly hashHex: string;
  readonly createdAt: number;
}

function digestToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

function validTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= LLM_ID_MAX_LENGTH;
}

export class TaskMcpTokenRegistry {
  private readonly maxActiveTasks: number;
  private readonly randomSource: TokenRandomSource;
  private readonly clock: TokenClock;
  private readonly entriesByTask = new Map<string, TokenEntry>();
  private readonly taskByHash = new Map<string, string>();

  constructor(options: TaskMcpTokenRegistryOptions = {}) {
    const maxActiveTasks = options.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASK_TOKENS;
    if (!Number.isSafeInteger(maxActiveTasks) || maxActiveTasks < 1 || maxActiveTasks > 100_000) {
      throw new RangeError('maxActiveTasks must be a positive bounded integer');
    }
    this.maxActiveTasks = maxActiveTasks;
    this.randomSource = options.randomBytes ?? ((size) => randomBytes(size));
    this.clock = options.clock ?? (() => Date.now());
  }

  get activeCount(): number {
    return this.entriesByTask.size;
  }

  get maxTasks(): number {
    return this.maxActiveTasks;
  }

  has(taskId: string): boolean {
    return this.entriesByTask.has(taskId);
  }

  issue(taskId: string): IssuedTaskMcpToken {
    if (!validTaskId(taskId)) {
      throw new TokenRegistryError('invalid_request', 'Task id is invalid');
    }
    if (this.entriesByTask.has(taskId)) {
      throw new TokenRegistryError('conflict', 'A token is already active for this task');
    }
    if (this.entriesByTask.size >= this.maxActiveTasks) {
      throw new TokenRegistryError('too_large', 'Active task token capacity reached');
    }

    for (let attempt = 0; attempt < TOKEN_COLLISION_ATTEMPTS; attempt += 1) {
      const bytes = this.randomSource(TASK_MCP_TOKEN_BYTES);
      if (!(bytes instanceof Uint8Array) || bytes.length !== TASK_MCP_TOKEN_BYTES) {
        throw new TokenRegistryError(
          'internal',
          'Random source returned an unexpected byte length',
        );
      }
      const token = Buffer.from(bytes).toString('base64url');
      const hash = digestToken(token);
      const hashHex = hash.toString('hex');
      if (this.taskByHash.has(hashHex)) continue;
      const createdAt = this.clock();
      if (!Number.isFinite(createdAt)) {
        throw new TokenRegistryError('internal', 'Clock returned an invalid time');
      }
      this.entriesByTask.set(taskId, { hash, hashHex, createdAt });
      this.taskByHash.set(hashHex, taskId);
      return { taskId, token, createdAt };
    }
    throw new TokenRegistryError('internal', 'Unable to generate a unique task token');
  }

  /**
   * Resolves a presented bearer token to its task id. Returns null for unknown, malformed or
   * revoked tokens and for tokens issued to another task.
   */
  resolve(token: string | null | undefined): string | null {
    if (typeof token !== 'string' || token.length < 1 || token.length > MAX_TOKEN_INPUT_LENGTH) {
      return null;
    }
    const digest = digestToken(token);
    const taskId = this.taskByHash.get(digest.toString('hex'));
    if (taskId === undefined) return null;
    const entry = this.entriesByTask.get(taskId);
    if (!entry) return null;
    if (entry.hash.length !== digest.length) return null;
    if (!timingSafeEqual(entry.hash, digest)) return null;
    return taskId;
  }

  /** Resolves a token only when it belongs to the expected task (foreign tokens are rejected). */
  resolveForTask(taskId: string, token: string | null | undefined): boolean {
    return this.resolve(token) === taskId;
  }

  revoke(taskId: string): boolean {
    const entry = this.entriesByTask.get(taskId);
    if (!entry) return false;
    this.entriesByTask.delete(taskId);
    this.taskByHash.delete(entry.hashHex);
    entry.hash.fill(0);
    return true;
  }

  revokeAll(): void {
    for (const entry of this.entriesByTask.values()) {
      entry.hash.fill(0);
    }
    this.entriesByTask.clear();
    this.taskByHash.clear();
  }
}
