/*
 * Copyright 2025-present Mohamed Boudra.
 * Modifications Copyright 2026 Ophinion contributors.
 * Adapted from Paseo 0.22.4 (https://github.com/getpaseo/paseo),
 * commit 24017c51a4a9371c662b3b7636b79ee22b87f4ef,
 * packages/desktop/src/preload-sandbox.test.ts (preload sandbox import guard).
 * Licensed under the Apache License, Version 2.0; see THIRD_PARTY_NOTICES.md.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { DESKTOP_BRIDGE_EVENT_CHANNEL, DESKTOP_BRIDGE_INVOKE_CHANNEL } from './bridge-protocol.js';

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function runtimeSpecifiersFromJavaScript(source: string): string[] {
  const sourceFile = ts.createSourceFile(
    'preload.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const specifiers: string[] = [];
  const record = (node: ts.Expression | undefined): void => {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require'
    ) {
      record(node.arguments[0]);
    } else if (ts.isImportDeclaration(node)) {
      record(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function emitPreload(): Map<string, string> {
  const configPath = path.join(packageRoot, 'tsconfig.preload.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, packageRoot);
  if (parsed.errors.length > 0) {
    throw new Error(
      parsed.errors
        .map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n'))
        .join('\n'),
    );
  }
  const tempDir = mkdtempSync(path.join(tmpdir(), 'ophinion-preload-'));
  try {
    const program = ts.createProgram(parsed.fileNames, {
      ...parsed.options,
      outDir: tempDir,
      noEmit: false,
      declaration: false,
      declarationMap: false,
      sourceMap: false,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    if (diagnostics.length > 0) {
      throw new Error(
        diagnostics
          .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
          .join('\n'),
      );
    }
    const emitted = new Map<string, string>();
    const result = program.emit(undefined, (fileName, text) => {
      emitted.set(fileName, text);
    });
    if (result.emitSkipped) {
      throw new Error('Preload emit was skipped.');
    }
    return emitted;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function preloadEmittedJavaScript(): string {
  const emitted = emitPreload();
  const preloadOutput = [...emitted.entries()].find(
    ([fileName]) => path.basename(fileName) === 'preload.js',
  );
  if (!preloadOutput) {
    throw new Error(`Emitted preload not found among: ${[...emitted.keys()].join(', ')}`);
  }
  return preloadOutput[1];
}

describe('preload sandbox safety', () => {
  it('emits only electron as a runtime module load', () => {
    const emitted = preloadEmittedJavaScript();
    const specifiers = runtimeSpecifiersFromJavaScript(emitted);
    expect(specifiers).toEqual(['electron']);
  });

  it('keeps bridge channel literals aligned with the shared contract', () => {
    const emitted = preloadEmittedJavaScript();
    expect(emitted).toContain(DESKTOP_BRIDGE_INVOKE_CHANNEL);
    expect(emitted).toContain(DESKTOP_BRIDGE_EVENT_CHANNEL);
  });

  it('exposes only the documented invoke and subscribe functions', () => {
    const source = readFileSync(path.join(packageRoot, 'src/preload.ts'), 'utf8');
    expect(source).toContain("exposeInMainWorld('ophinionDesktop'");
    expect(source).not.toContain('nodeIntegration');
    expect(source).not.toContain('ipcRenderer.send(');
    expect(source).not.toContain('ipcRenderer.sendSync(');
  });
});
