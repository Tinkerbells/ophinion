import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { PROGRAM_AUTHORING_SKILL } from '@ophinion/program';
import {
  PROGRAM_AUTHORING_CLI_ENV,
  TASK_MCP_TOKEN_ENV,
  TASK_MCP_URL_ENV,
  provisionProgramAuthoringWorkspace,
  resolveProgramCliEntry,
} from './program-workspace.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-program-workspace-'));
  dirs.push(dir);
  return dir;
}

async function allFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const directory = stack.pop();
    if (!directory) continue;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else files.push(path);
    }
  }
  return files;
}

describe('program authoring workspace provisioning', () => {
  test('writes the shipped skill and executable CLI shim without secrets and returns env overrides', async () => {
    const workspace = await makeDir();
    const token = 'task-token-secret-value';
    const ownerToken = 'owner-runtime-token-sentinel';
    const cliEntry = '/opt/ophinion/cli/main.js';
    const provisioned = await provisionProgramAuthoringWorkspace({
      workspacePath: workspace,
      mcpUrl: 'http://127.0.0.1:4321/internal/mcp',
      token,
      cliEntry,
      existingPath: '/usr/local/bin:/usr/bin',
    });

    expect(provisioned.skillPath).toBe(
      join(workspace, '.ophinion/skills/program-authoring/SKILL.md'),
    );
    expect(provisioned.shimPath).toBe(join(workspace, '.ophinion/bin/ophinion'));
    expect(await readFile(provisioned.skillPath, 'utf8')).toBe(PROGRAM_AUTHORING_SKILL);
    const shim = await readFile(provisioned.shimPath, 'utf8');
    expect(shim.startsWith('#!/bin/sh\n')).toBe(true);
    expect(shim).toContain('ELECTRON_RUN_AS_NODE=1');
    expect(shim).toContain(cliEntry);
    expect(shim).not.toContain(token);
    expect(shim).not.toContain(ownerToken);
    expect((await stat(provisioned.shimPath)).mode & 0o111).not.toBe(0);
    expect(provisioned.envOverrides).toEqual({
      [TASK_MCP_URL_ENV]: 'http://127.0.0.1:4321/internal/mcp',
      [TASK_MCP_TOKEN_ENV]: token,
      PATH: `${join(workspace, '.ophinion/bin')}:/usr/local/bin:/usr/bin`,
    });

    for (const file of await allFiles(workspace)) {
      const content = await readFile(file, 'utf8');
      expect(content).not.toContain(token);
      expect(content).not.toContain(ownerToken);
    }
    expect(JSON.stringify(provisioned.envOverrides)).not.toContain(ownerToken);
  });

  test('resolves injected and environment CLI entries before packaged or monorepo candidates', () => {
    const previous = process.env[PROGRAM_AUTHORING_CLI_ENV];
    try {
      expect(resolveProgramCliEntry('/injected/cli/main.mjs')).toBe('/injected/cli/main.mjs');
      process.env[PROGRAM_AUTHORING_CLI_ENV] = '/env/cli/main.mjs';
      expect(resolveProgramCliEntry()).toBe('/env/cli/main.mjs');
      delete process.env[PROGRAM_AUTHORING_CLI_ENV];
      expect(resolveProgramCliEntry()).toMatch(/cli\/(?:dist\/main\.js|main\.mjs)$/);
    } finally {
      if (previous === undefined) delete process.env[PROGRAM_AUTHORING_CLI_ENV];
      else process.env[PROGRAM_AUTHORING_CLI_ENV] = previous;
    }
  });

  test('rejects missing provisioning inputs', async () => {
    const workspace = await makeDir();
    await expect(
      provisionProgramAuthoringWorkspace({
        workspacePath: workspace,
        mcpUrl: '',
        token: 'token',
      }),
    ).rejects.toThrow(/MCP URL/);
    await expect(
      provisionProgramAuthoringWorkspace({
        workspacePath: workspace,
        mcpUrl: 'http://127.0.0.1:1/internal/mcp',
        token: '',
      }),
    ).rejects.toThrow(/task token/);
  });
});
