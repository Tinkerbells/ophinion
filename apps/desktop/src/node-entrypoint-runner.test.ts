import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from './node-entrypoint-runner.js';

const originalArgv = [...process.argv];
const tempDirs: string[] = [];

afterEach(() => {
  process.argv = [...originalArgv];
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createArgvWriter(): { entryPath: string; argvFile: string } {
  const directory = mkdtempSync(path.join(tmpdir(), 'ophinion-entrypoint-runner-'));
  tempDirs.push(directory);
  const argvFile = path.join(directory, 'argv.json');
  const entryPath = path.join(directory, 'entry.mjs');
  writeFileSync(
    entryPath,
    `import { writeFileSync } from 'node:fs';\n` +
      `writeFileSync(process.env.OPHINION_TEST_ARGV_FILE, JSON.stringify(process.argv), 'utf8');\n`,
    'utf8',
  );
  process.env.OPHINION_TEST_ARGV_FILE = argvFile;
  return { entryPath, argvFile };
}

describe('node entrypoint runner', () => {
  it('normalizes node-script argv so the daemon sees a standard script invocation', async () => {
    const { entryPath, argvFile } = createArgvWriter();
    process.argv = ['custom-node', '/runner.cjs', 'node-script', entryPath, '--flag', 'value'];

    await main();

    expect(JSON.parse(readFileSync(argvFile, 'utf8'))).toEqual([
      'custom-node',
      entryPath,
      '--flag',
      'value',
    ]);
  });

  it('supports bare argv mode by passing only the remaining arguments', async () => {
    const { entryPath, argvFile } = createArgvWriter();
    process.argv = ['custom-node', '/runner.cjs', 'bare', entryPath, '--flag', 'value'];

    await main();

    const argv = JSON.parse(readFileSync(argvFile, 'utf8')) as string[];
    expect(argv[0]).toBe('custom-node');
    expect(argv.slice(1)).toEqual(['--flag', 'value']);
  });

  it('rejects unsupported argv modes and missing entrypoint paths', async () => {
    process.argv = ['custom-node', '/runner.cjs', 'esm', '/ophinion-test/entry.mjs'];
    await expect(main()).rejects.toThrow('Unsupported node entrypoint argv mode: esm');
    process.argv = ['custom-node', '/runner.cjs', 'bare'];
    await expect(main()).rejects.toThrow('Missing node entrypoint path.');
  });
});
