/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/daemon/node-entrypoint-runner.ts (Electron-as-Node entrypoint runner).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { pathToFileURL } from 'node:url';

export async function main(): Promise<void> {
  const [argvMode, entryPath, ...args] = process.argv.slice(2);
  if (argvMode !== 'bare' && argvMode !== 'node-script') {
    throw new Error(`Unsupported node entrypoint argv mode: ${argvMode ?? '<missing>'}`);
  }
  if (!entryPath) {
    throw new Error('Missing node entrypoint path.');
  }

  process.argv =
    argvMode === 'bare'
      ? [process.argv[0] ?? 'node', ...args]
      : [process.argv[0] ?? 'node', entryPath, ...args];
  // The entry path is selected by the daemon launcher at runtime, so a static import cannot work.
  await import(pathToFileURL(entryPath).href);
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
