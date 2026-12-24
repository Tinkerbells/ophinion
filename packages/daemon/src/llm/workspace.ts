// Core-owned harness workspaces rooted at <dataDir>/workspaces with mode 0700. Ephemeral
// workspaces are per task and removed on release/shutdown; shared workspaces are caller-scoped,
// TTL-bounded and quota-scanned with bounded directory walks.

import { randomBytes } from 'node:crypto';
import type { Dir, Stats } from 'node:fs';
import { chmod, lstat, mkdir, opendir, rm, rmdir, stat, utimes } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  LLM_CALLER_ID_MAX_LENGTH,
  LLM_ID_MAX_LENGTH,
  LLM_WORKSPACE_ID_MAX_LENGTH,
  type WorkspaceId,
  type WorkspaceSpec,
} from '@ophinion/protocol/llm';

export type WorkspaceErrorCode =
  'invalid_request' | 'workspace_limit' | 'not_found' | 'conflict' | 'internal';

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

export interface WorkspaceHandle {
  workspaceId: WorkspaceId;
  kind: 'ephemeral' | 'shared';
  path: string;
  callerId: string;
  taskId: string;
  sharedId?: string;
  reused: boolean;
}

export type WorkspaceQuotaFailureReason =
  'size' | 'file_count' | 'scan_truncated' | 'not_found' | 'unsafe_path';

export type WorkspaceQuotaResult =
  | { ok: true; bytes: number; files: number }
  | {
      ok: false;
      code: 'workspace_limit' | 'not_found' | 'invalid_request';
      reason: WorkspaceQuotaFailureReason;
      message: string;
      bytes: number;
      files: number;
    };

type QuotaScanFailure = Extract<WorkspaceQuotaResult, { ok: false }>;
interface QuotaScanState {
  bytes: number;
  files: number;
  visited: number;
  stack: string[];
}

export interface WorkspaceCleanupSummary {
  removedEphemeral: number;
  removedShared: number;
  truncated: boolean;
}

export interface WorkspaceShutdownSummary {
  removed: number;
  failed: number;
}

export interface WorkspaceManagerOptions {
  dataDir: string;
  clock?: (() => number) | undefined;
  onError?: ((error: unknown) => void) | undefined;
  maxEphemeralWorkspaces?: number | undefined;
  maxSharedWorkspaces?: number | undefined;
  maxOpenHandles?: number | undefined;
  sharedTtlMs?: number | undefined;
  ephemeralGraceMs?: number | undefined;
  maxWorkspaceBytes?: number | undefined;
  maxWorkspaceFiles?: number | undefined;
  maxScanEntries?: number | undefined;
}

const DEFAULT_MAX_EPHEMERAL = 64;
const DEFAULT_MAX_SHARED = 32;
const DEFAULT_MAX_OPEN_HANDLES = 256;
const DEFAULT_SHARED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_EPHEMERAL_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_WORKSPACE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_WORKSPACE_FILES = 2000;
const DEFAULT_MAX_SCAN_ENTRIES = 5000;
const MAX_EPHEMERAL_HARD = 1024;
const MAX_SHARED_HARD = 256;
const MAX_OPEN_HARD = 4096;
const MAX_SCAN_HARD = 200_000;
const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

interface BoundedScan {
  truncated: boolean;
  entries: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function isMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

function isNotEmptyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ((error as { code?: unknown }).code === 'ENOTEMPTY' ||
      (error as { code?: unknown }).code === 'EEXIST')
  );
}

function validateSegment(value: unknown, maxLength: number, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    !SEGMENT_PATTERN.test(value)
  ) {
    throw new WorkspaceError(
      'invalid_request',
      `${label} must be 1-${maxLength} characters of letters, digits, dot, dash or underscore`,
    );
  }
  return value;
}

function ensureInside(root: string, candidate: string): string {
  const resolved = resolve(candidate);
  const rel = relative(root, resolved);
  if (
    rel.length === 0 ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    resolve(root, rel) !== resolved
  ) {
    throw new WorkspaceError('invalid_request', 'Workspace path escapes the workspace root');
  }
  return resolved;
}

export class WorkspaceManager {
  readonly dataDir: string;
  readonly rootPath: string;
  private readonly ephemeralRoot: string;
  private readonly sharedRoot: string;
  private readonly clock: () => number;
  private readonly reportError: (error: unknown) => void;
  private readonly maxEphemeralWorkspaces: number;
  private readonly maxSharedWorkspaces: number;
  private readonly maxOpenHandles: number;
  private readonly sharedTtlMs: number;
  private readonly ephemeralGraceMs: number;
  private readonly maxWorkspaceBytes: number;
  private readonly maxWorkspaceFiles: number;
  private readonly maxScanEntries: number;
  private readonly handles = new Map<string, WorkspaceHandle>();
  private rootPromise: Promise<void> | undefined;

  constructor(options: WorkspaceManagerOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw new WorkspaceError('invalid_request', 'WorkspaceManager requires a dataDir');
    }
    this.dataDir = resolve(options.dataDir);
    this.rootPath = join(this.dataDir, 'workspaces');
    this.ephemeralRoot = join(this.rootPath, 'ephemeral');
    this.sharedRoot = join(this.rootPath, 'shared');
    this.clock = options.clock ?? Date.now;
    this.reportError =
      options.onError ??
      ((error) => {
        process.stderr.write(`[ophinion/daemon] workspace manager failure: ${String(error)}\n`);
      });
    this.maxEphemeralWorkspaces = clampInt(
      options.maxEphemeralWorkspaces,
      DEFAULT_MAX_EPHEMERAL,
      1,
      MAX_EPHEMERAL_HARD,
    );
    this.maxSharedWorkspaces = clampInt(
      options.maxSharedWorkspaces,
      DEFAULT_MAX_SHARED,
      1,
      MAX_SHARED_HARD,
    );
    this.maxOpenHandles = clampInt(
      options.maxOpenHandles,
      DEFAULT_MAX_OPEN_HANDLES,
      1,
      MAX_OPEN_HARD,
    );
    this.sharedTtlMs = clampInt(
      options.sharedTtlMs,
      DEFAULT_SHARED_TTL_MS,
      1,
      366 * 24 * 3600 * 1000,
    );
    this.ephemeralGraceMs = clampInt(
      options.ephemeralGraceMs,
      DEFAULT_EPHEMERAL_GRACE_MS,
      0,
      30 * 24 * 3600 * 1000,
    );
    this.maxWorkspaceBytes = clampInt(
      options.maxWorkspaceBytes,
      DEFAULT_MAX_WORKSPACE_BYTES,
      1,
      1024 * 1024 * 1024 * 1024,
    );
    this.maxWorkspaceFiles = clampInt(
      options.maxWorkspaceFiles,
      DEFAULT_MAX_WORKSPACE_FILES,
      1,
      1_000_000,
    );
    this.maxScanEntries = clampInt(
      options.maxScanEntries,
      DEFAULT_MAX_SCAN_ENTRIES,
      1,
      MAX_SCAN_HARD,
    );
  }

  /** Ensures the root exists with 0700 and removes stale workspaces left by earlier processes. */
  async init(): Promise<WorkspaceCleanupSummary> {
    await this.ensureRoot();
    return this.cleanupStale();
  }

  async create(input: {
    taskId: string;
    callerId: string;
    spec?: WorkspaceSpec | undefined;
  }): Promise<WorkspaceHandle> {
    const taskId = validateSegment(input.taskId, LLM_ID_MAX_LENGTH, 'task id');
    if (this.handles.has(taskId)) {
      throw new WorkspaceError('conflict', 'Task already has an active workspace handle');
    }
    if (this.handles.size >= this.maxOpenHandles) {
      throw new WorkspaceError('workspace_limit', 'Too many open workspaces');
    }
    await this.ensureRoot();
    const spec = input.spec ?? { kind: 'ephemeral' };
    if (spec.kind === 'shared') return this.acquireShared(taskId, input.callerId, spec.id);
    return this.acquireEphemeral(taskId, input.callerId);
  }

  getHandle(taskId: string): WorkspaceHandle | undefined {
    const handle = this.handles.get(taskId);
    return handle === undefined ? undefined : { ...handle };
  }

  listHandles(): WorkspaceHandle[] {
    return [...this.handles.values()].map((handle) => ({ ...handle }));
  }

  /**
   * Removes ephemeral workspace files and releases the task handle. Shared workspace files are
   * retained until TTL expiry or explicit cleanup.
   */
  async release(taskId: string): Promise<boolean> {
    const handle = this.handles.get(taskId);
    if (handle === undefined) return false;
    if (handle.kind === 'ephemeral') {
      try {
        await rm(handle.path, { recursive: true, force: true });
      } catch (error) {
        this.reportError(error);
        throw new WorkspaceError('internal', 'Failed to remove ephemeral workspace', {
          cause: error,
        });
      }
    }
    this.handles.delete(taskId);
    return true;
  }

  async releaseMany(taskIds: readonly string[]): Promise<void> {
    for (const taskId of taskIds) {
      await this.release(taskId);
    }
  }

  /** Removes every active ephemeral workspace; shared workspaces are retained. */
  async shutdown(): Promise<WorkspaceShutdownSummary> {
    const ephemeralIds: string[] = [];
    for (const handle of this.handles.values()) {
      if (handle.kind === 'ephemeral') ephemeralIds.push(handle.taskId);
    }
    let removed = 0;
    let failed = 0;
    for (const taskId of ephemeralIds) {
      try {
        if (await this.release(taskId)) removed += 1;
      } catch (error) {
        failed += 1;
        this.reportError(error);
      }
    }
    return { removed, failed };
  }

  /** Bounded startup cleanup for stale ephemeral directories and expired shared workspaces. */
  async cleanupStale(): Promise<WorkspaceCleanupSummary> {
    await this.ensureRoot();
    const nowMs = this.clock();
    let removedEphemeral = 0;
    let removedShared = 0;
    let truncated = false;
    const ephemeralScan = await this.scanRoot(this.ephemeralRoot, async (entryName, entryPath) => {
      try {
        const info = await lstat(entryPath);
        if (nowMs - info.mtimeMs <= this.ephemeralGraceMs) return;
        await rm(entryPath, { recursive: true, force: true });
        removedEphemeral += 1;
      } catch (error) {
        if (isMissingError(error)) return;
        this.reportError(error);
      }
    });
    truncated = truncated || ephemeralScan.truncated;

    const sharedCallers = await this.scanRoot(this.sharedRoot, async (_callerName, callerPath) => {
      const callerScan = await this.scanRoot(callerPath, async (_workspaceName, workspacePath) => {
        try {
          const info = await lstat(workspacePath);
          if (nowMs - info.mtimeMs <= this.sharedTtlMs) return;
          await rm(workspacePath, { recursive: true, force: true });
          removedShared += 1;
        } catch (error) {
          if (isMissingError(error)) return;
          this.reportError(error);
        }
      });
      if (callerScan.truncated) truncated = true;
      try {
        await rmdir(callerPath);
      } catch (error) {
        if (!isMissingError(error) && !isNotEmptyError(error)) this.reportError(error);
      }
    });
    if (sharedCallers.truncated) truncated = true;
    return { removedEphemeral, removedShared, truncated };
  }

  /**
   * Bounded quota scan for a task workspace. Symlinks are counted but never followed. Exceeding
   * bytes/files or the scan entry bound fails with `workspace_limit`.
   */
  async checkQuota(taskId: string): Promise<WorkspaceQuotaResult> {
    const handle = this.handles.get(taskId);
    if (handle === undefined) {
      return {
        ok: false,
        code: 'not_found',
        reason: 'not_found',
        message: 'No workspace is allocated for this task',
        bytes: 0,
        files: 0,
      };
    }
    const result = await this.scanQuota(handle.path);
    if (!result.ok) return result;
    if (result.bytes > this.maxWorkspaceBytes) {
      return {
        ok: false,
        code: 'workspace_limit',
        reason: 'size',
        message: `Workspace exceeds the ${this.maxWorkspaceBytes} byte limit`,
        bytes: result.bytes,
        files: result.files,
      };
    }
    if (result.files > this.maxWorkspaceFiles) {
      return {
        ok: false,
        code: 'workspace_limit',
        reason: 'file_count',
        message: `Workspace exceeds the ${this.maxWorkspaceFiles} file limit`,
        bytes: result.bytes,
        files: result.files,
      };
    }
    return { ok: true, bytes: result.bytes, files: result.files };
  }

  // --- internals -----------------------------------------------------------

  private async ensureRoot(): Promise<void> {
    if (this.rootPromise === undefined) {
      const root = this.rootPath;
      this.rootPromise = (async () => {
        await mkdir(root, { recursive: true, mode: 0o700 });
        await chmod(root, 0o700);
      })();
      this.rootPromise.catch(() => {
        this.rootPromise = undefined;
      });
    }
    await this.rootPromise;
  }

  private async createDirectory(directory: string): Promise<void> {
    const parent = dirname(directory);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!isNotEmptyError(error)) throw error;
    }
    await chmod(directory, 0o700);
  }

  private async acquireEphemeral(taskId: string, callerId: string): Promise<WorkspaceHandle> {
    const activeEphemeral = [...this.handles.values()].filter(
      (handle) => handle.kind === 'ephemeral',
    ).length;
    if (activeEphemeral >= this.maxEphemeralWorkspaces) {
      throw new WorkspaceError('workspace_limit', 'Too many active ephemeral workspaces');
    }
    if (
      typeof callerId !== 'string' ||
      callerId.trim().length === 0 ||
      callerId.length > LLM_CALLER_ID_MAX_LENGTH
    ) {
      throw new WorkspaceError('invalid_request', 'caller id is required');
    }
    const suffix = randomBytes(12).toString('hex');
    const workspaceId = `ephemeral/${suffix}`;
    const workspacePath = ensureInside(this.rootPath, join(this.ephemeralRoot, suffix));
    await mkdir(this.ephemeralRoot, { recursive: true, mode: 0o700 });
    await chmod(this.ephemeralRoot, 0o700);
    await this.createDirectory(workspacePath);
    const handle: WorkspaceHandle = {
      workspaceId,
      kind: 'ephemeral',
      path: workspacePath,
      callerId,
      taskId,
      reused: false,
    };
    this.handles.set(taskId, handle);
    return { ...handle };
  }

  private async acquireShared(
    taskId: string,
    callerIdRaw: string,
    sharedIdRaw: string,
  ): Promise<WorkspaceHandle> {
    const callerId = validateSegment(
      callerIdRaw,
      Math.min(LLM_CALLER_ID_MAX_LENGTH, 64),
      'caller id',
    );
    const sharedId = validateSegment(sharedIdRaw, LLM_WORKSPACE_ID_MAX_LENGTH, 'workspace id');
    const workspaceId = `shared/${callerId}/${sharedId}`;
    if (workspaceId.length > LLM_WORKSPACE_ID_MAX_LENGTH) {
      throw new WorkspaceError(
        'invalid_request',
        `Shared workspace id exceeds ${LLM_WORKSPACE_ID_MAX_LENGTH} characters`,
      );
    }
    const callerDir = ensureInside(this.rootPath, join(this.sharedRoot, callerId));
    const workspacePath = ensureInside(this.rootPath, join(callerDir, sharedId));
    const nowMs = this.clock();
    const existing = await this.inspectShared(workspacePath);
    if (existing === 'file') {
      throw new WorkspaceError('conflict', 'Shared workspace path is not a directory');
    }
    if (existing !== 'missing' && existing !== 'expired') {
      const reused = await this.touchShared(workspacePath, nowMs);
      if (reused) {
        const handle: WorkspaceHandle = {
          workspaceId,
          kind: 'shared',
          path: workspacePath,
          callerId,
          taskId,
          sharedId,
          reused: true,
        };
        this.handles.set(taskId, handle);
        return { ...handle };
      }
    }
    if (existing === 'expired') {
      await rm(workspacePath, { recursive: true, force: true });
    }
    const count = await this.countSharedWorkspaces();
    if (count.truncated) {
      throw new WorkspaceError(
        'workspace_limit',
        'Shared workspace quota scan exceeded its entry bound',
      );
    }
    if (count.count >= this.maxSharedWorkspaces) {
      throw new WorkspaceError('workspace_limit', 'Shared workspace quota is full');
    }
    await mkdir(this.sharedRoot, { recursive: true, mode: 0o700 });
    await chmod(this.sharedRoot, 0o700);
    await this.createDirectory(callerDir);
    await this.createDirectory(workspacePath);
    const handle: WorkspaceHandle = {
      workspaceId,
      kind: 'shared',
      path: workspacePath,
      callerId,
      taskId,
      sharedId,
      reused: false,
    };
    this.handles.set(taskId, handle);
    return { ...handle };
  }

  private async inspectShared(
    workspacePath: string,
  ): Promise<'missing' | 'expired' | 'active' | 'file'> {
    try {
      const info = await lstat(workspacePath);
      if (info.isSymbolicLink() || !info.isDirectory()) return 'file';
      const expired = this.clock() - info.mtimeMs > this.sharedTtlMs;
      return expired ? 'expired' : 'active';
    } catch (error) {
      if (isMissingError(error)) return 'missing';
      throw error;
    }
  }

  private async touchShared(workspacePath: string, nowMs: number): Promise<boolean> {
    try {
      const info = await stat(workspacePath);
      if (!info.isDirectory()) return false;
      const date = new Date(nowMs);
      await utimes(workspacePath, date, date);
      return true;
    } catch (error) {
      if (isMissingError(error)) return false;
      throw error;
    }
  }

  private async countSharedWorkspaces(): Promise<{ count: number; truncated: boolean }> {
    let count = 0;
    let nestedTruncated = false;
    const callers = await this.scanRoot(this.sharedRoot, async (_name, callerPath) => {
      const callerScan = await this.scanRoot(callerPath, async (_workspaceName, workspacePath) => {
        try {
          const info = await lstat(workspacePath);
          if (info.isDirectory() && !info.isSymbolicLink()) count += 1;
        } catch (error) {
          if (!isMissingError(error)) this.reportError(error);
        }
      });
      if (callerScan.truncated) nestedTruncated = true;
    });
    return { count, truncated: callers.truncated || nestedTruncated };
  }

  /**
   * Walks one directory level with opendir so reads stay lazy and capped by maxScanEntries.
   * Returns whether the scan was truncated by the entry bound.
   */
  private async scanRoot(
    directory: string,
    onEntry: (name: string, entryPath: string) => Promise<void>,
  ): Promise<BoundedScan> {
    let entries = 0;
    let truncated = false;
    let handle: Dir;
    try {
      handle = await opendir(directory);
    } catch (error) {
      if (isMissingError(error)) return { truncated: false, entries: 0 };
      throw error;
    }
    try {
      for await (const entry of handle) {
        if (entries >= this.maxScanEntries) {
          truncated = true;
          break;
        }
        entries += 1;
        await onEntry(entry.name, join(directory, entry.name));
      }
    } catch (error) {
      if (!isMissingError(error)) {
        this.reportError(error);
        throw error;
      }
    }
    return { truncated, entries };
  }

  private quotaFailure(
    state: QuotaScanState,
    reason: WorkspaceQuotaFailureReason,
    message: string,
    code: QuotaScanFailure['code'] = 'workspace_limit',
  ): QuotaScanFailure {
    return { ok: false, code, reason, message, bytes: state.bytes, files: state.files };
  }

  private async inspectQuotaEntry(entryPath: string): Promise<Stats | null> {
    try {
      return await lstat(entryPath);
    } catch (error) {
      if (isMissingError(error)) return null;
      this.reportError(error);
      throw new WorkspaceError('internal', 'Failed to inspect workspace entry', { cause: error });
    }
  }

  private async scanQuotaDirectory(
    directory: string,
    rootPath: string,
    state: QuotaScanState,
  ): Promise<QuotaScanFailure | null> {
    let handle: Dir;
    try {
      handle = await opendir(directory);
    } catch (error) {
      if (isMissingError(error) && directory === rootPath) {
        return this.quotaFailure(state, 'not_found', 'Workspace directory is missing', 'not_found');
      }
      this.reportError(error);
      throw new WorkspaceError('internal', 'Failed to scan workspace quota', { cause: error });
    }
    for await (const entry of handle) {
      state.visited += 1;
      if (state.visited > this.maxScanEntries) {
        return this.quotaFailure(
          state,
          'scan_truncated',
          `Workspace quota scan exceeded ${this.maxScanEntries} entries`,
        );
      }
      const entryPath = join(directory, entry.name);
      const info = await this.inspectQuotaEntry(entryPath);
      if (info === null) continue;
      if (info.isDirectory()) {
        state.stack.push(entryPath);
      } else {
        state.files += 1;
        state.bytes += info.size;
      }
      const failure = this.quotaBoundFailure(state);
      if (failure !== null) return failure;
    }
    return null;
  }

  private quotaBoundFailure(state: QuotaScanState): QuotaScanFailure | null {
    if (state.bytes > this.maxWorkspaceBytes) {
      return this.quotaFailure(
        state,
        'size',
        `Workspace exceeds the ${this.maxWorkspaceBytes} byte limit`,
      );
    }
    if (state.files > this.maxWorkspaceFiles) {
      return this.quotaFailure(
        state,
        'file_count',
        `Workspace exceeds the ${this.maxWorkspaceFiles} file limit`,
      );
    }
    return null;
  }

  private async scanQuota(rootPath: string): Promise<WorkspaceQuotaResult> {
    const state: QuotaScanState = { bytes: 0, files: 0, visited: 0, stack: [rootPath] };
    while (state.stack.length > 0) {
      const directory = state.stack.pop() as string;
      const failure = await this.scanQuotaDirectory(directory, rootPath, state);
      if (failure !== null) return failure;
    }
    return { ok: true, bytes: state.bytes, files: state.files };
  }
}
