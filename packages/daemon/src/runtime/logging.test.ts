import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createSafeLogger, type StructuredLogEntry } from '../llm/errors.js';
import { createBoundedFileLogSink, createRedactingLogSink } from './logging.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-log-sink-'));
  dirs.push(dir);
  return dir;
}

function entry(index: number, patch: Partial<StructuredLogEntry> = {}): StructuredLogEntry {
  return {
    level: 'info',
    event: 'test.event',
    fields: { index, padding: 'x'.repeat(40) },
    ...patch,
  };
}

describe('bounded structured local log sink', () => {
  test('writes JSON lines and keeps rotated generations bounded', async () => {
    const dir = await tempDir();
    const filePath = join(dir, 'runtime', 'daemon.log');
    const sink = createBoundedFileLogSink({
      filePath,
      maxBytes: 512,
      maxEntryBytes: 256,
      backups: 2,
    });
    for (let index = 0; index < 40; index += 1) sink.write(entry(index));

    const files = await readdir(join(dir, 'runtime'));
    expect(files.sort()).toEqual(['daemon.log', 'daemon.log.1', 'daemon.log.2']);
    let totalBytes = 0;
    for (const name of files) {
      const metadata = await stat(join(dir, 'runtime', name));
      totalBytes += metadata.size;
    }
    expect(totalBytes).toBeLessThanOrEqual(512 * 3);

    const lines = (await readFile(filePath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as StructuredLogEntry);
    expect(lines.at(-1)?.fields?.index).toBe(39);
    expect(lines.map((line) => line.event)).toEqual(lines.map(() => 'test.event'));
  });

  test('reserves the newline at the exact maxBytes boundary and keeps JSON valid', async () => {
    const dir = await tempDir();
    const filePath = join(dir, 'daemon.log');
    const maxBytes = 256;
    const sink = createBoundedFileLogSink({
      filePath,
      maxBytes,
      maxEntryBytes: maxBytes,
      backups: 1,
    });
    const base = { level: 'info' as const, event: 'boundary', fields: { pad: '' } };
    const target = maxBytes - 1;
    const padding = 'x'.repeat(target - Buffer.byteLength(JSON.stringify(base)));
    const exact: StructuredLogEntry = {
      level: 'info',
      event: 'boundary',
      fields: { pad: padding },
    };
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(target);
    sink.write(exact);
    const written = await readFile(filePath);
    expect(written).toHaveLength(maxBytes);
    expect(written.at(-1)).toBe(0x0a);
    expect(JSON.parse(written.subarray(0, -1).toString('utf8'))).toEqual(exact);

    sink.write({ level: 'warn', event: 'too-large', fields: { payload: 'z'.repeat(1000) } });
    expect((await stat(filePath)).size).toBeLessThanOrEqual(maxBytes);
    expect((await stat(`${filePath}.1`)).size).toBe(maxBytes);
    const parsed = JSON.parse((await readFile(filePath, 'utf8')).trim()) as StructuredLogEntry;
    expect(parsed).toMatchObject({
      level: 'warn',
      event: 'too-large',
      fields: { truncated: true },
    });
  });

  test('replaces an oversized entry with a bounded marker and propagates write failures', async () => {
    const dir = await tempDir();
    const filePath = join(dir, 'daemon.log');
    const sink = createBoundedFileLogSink({ filePath, maxBytes: 512, maxEntryBytes: 128 });
    sink.write(entry(1, { fields: { payload: 'z'.repeat(4096) } }));
    const line = (await readFile(filePath, 'utf8')).trim();
    expect(Buffer.byteLength(`${line}\n`)).toBeLessThanOrEqual(129);
    expect(JSON.parse(line)).toMatchObject({
      event: 'test.event',
      fields: { truncated: true },
    });

    const blocker = join(dir, 'blocked');
    await writeFile(blocker, 'not a directory');
    const failing = createBoundedFileLogSink({ filePath: join(blocker, 'daemon.log') });
    expect(() => failing.write(entry(2))).toThrow();
  });

  test('redacts nested fields and keeps safe logger sink failures isolated', async () => {
    const dir = await tempDir();
    const filePath = join(dir, 'daemon.log');
    const secret = 'sk-runtime-secret';
    const base = createBoundedFileLogSink({ filePath });
    const sink = createRedactingLogSink(base, (text) => text.split(secret).join('[REDACTED]'));
    const failures: unknown[] = [];
    const logger = createSafeLogger({
      sink,
      onError: (error) => failures.push(error),
    });
    logger.info('task.finished', {
      provider: 'p',
      nested: { token: `Bearer ${secret}`, items: [secret] },
      count: 2,
      ok: true,
    });
    const parsed = JSON.parse((await readFile(filePath, 'utf8')).trim()) as Record<string, unknown>;
    expect(JSON.stringify(parsed)).not.toContain(secret);
    expect(parsed.fields).toMatchObject({
      provider: 'p',
      nested: { token: 'Bearer [REDACTED]', items: ['[REDACTED]'] },
      count: 2,
      ok: true,
    });
    expect(failures).toHaveLength(0);

    let failuresFromThrowingSink = 0;
    const throwing = createSafeLogger({
      sink: {
        write() {
          throw new Error('disk full');
        },
      },
      onError: () => {
        failuresFromThrowingSink += 1;
      },
    });
    expect(() => throwing.info('task.finished', { count: 1 })).not.toThrow();
    expect(failuresFromThrowingSink).toBe(1);
  });
});
