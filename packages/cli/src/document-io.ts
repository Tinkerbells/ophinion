// Explicit document file I/O for the CLI. Reads only user-supplied program files and writes only
// the explicit export target through a same-directory temp file and atomic rename.

import { randomBytes } from 'node:crypto';
import { open, rename, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { PROGRAM_DOCUMENT_MAX_BYTES } from '@ophinion/program';

export interface AtomicWriteOptions {
  rename?: (from: string, to: string) => Promise<void>;
  remove?: (path: string) => Promise<void>;
}

export async function readProgramFile(filePath: string): Promise<Uint8Array> {
  const resolved = resolve(filePath);
  const handle = await open(resolved, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Program document path is not a regular file');
    const limit = PROGRAM_DOCUMENT_MAX_BYTES + 1;
    const length = Math.min(info.size, limit);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Writes content to a temp file in the target directory, fsyncs it, then renames over the target.
 * The existing target is preserved on any failure and temporary files are always cleaned up.
 */
export async function writeFileAtomic(
  targetPath: string,
  content: string,
  options: AtomicWriteOptions = {},
): Promise<void> {
  if (targetPath.trim().length === 0) throw new Error('Output path is empty');
  const target = resolve(targetPath);
  const directory = dirname(target);
  const tempSuffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const temp = join(directory, `.${basename(target)}.${tempSuffix}`);
  const removeTemp = options.remove ?? ((path: string) => rm(path, { force: true }));
  let handle: FileHandle | undefined;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await (options.rename ?? rename)(temp, target);
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await removeTemp(temp).catch(() => undefined);
    throw error;
  }
}
