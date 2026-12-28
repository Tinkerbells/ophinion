// Task-scoped program authoring workspace provisioning. Writes only the CLI shim and the shipped
// skill into the daemon-managed workspace; the task MCP URL and bearer token travel exclusively
// through the child process environment and are never written to workspace files.

import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROGRAM_AUTHORING_SKILL } from '@ophinion/program';

export const PROGRAM_AUTHORING_SKILL_RELATIVE_PATH = '.ophinion/skills/program-authoring/SKILL.md';
export const PROGRAM_AUTHORING_BIN_RELATIVE_PATH = '.ophinion/bin';
export const PROGRAM_AUTHORING_CLI_ENV = 'OPHINION_CLI_ENTRY';
export const TASK_MCP_URL_ENV = 'OPHINION_TASK_MCP_URL';
export const TASK_MCP_TOKEN_ENV = 'OPHINION_TASK_TOKEN';

export interface ProvisionProgramAuthoringWorkspaceOptions {
  workspacePath: string;
  mcpUrl: string;
  token: string;
  cliEntry?: string | undefined;
  /** Existing PATH to extend; defaults to the daemon process PATH. */
  existingPath?: string | undefined;
  /** Process platform; defaults to the daemon platform. */
  platform?: NodeJS.Platform | undefined;
}

export interface ProvisionedProgramAuthoringWorkspace {
  skillPath: string;
  shimPath: string;
  envOverrides: Record<string, string>;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

export function resolveProgramCliEntry(cliEntry?: string | undefined): string {
  const explicit = cliEntry?.trim() ?? process.env[PROGRAM_AUTHORING_CLI_ENV]?.trim();
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, '../../../cli/dist/main.js'),
    resolve(moduleDir, '../cli/main.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] as string;
}

function shimContents(cliEntry: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return `@echo off\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"${process.execPath}" "${cliEntry}" %*\r\n`;
  }
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${shellQuote(process.execPath)} ${shellQuote(cliEntry)} "$@"\n`;
}

export async function provisionProgramAuthoringWorkspace(
  options: ProvisionProgramAuthoringWorkspaceOptions,
): Promise<ProvisionedProgramAuthoringWorkspace> {
  if (typeof options.workspacePath !== 'string' || options.workspacePath.trim().length === 0) {
    throw new RangeError('Program workspace provisioning requires a workspace path');
  }
  if (typeof options.mcpUrl !== 'string' || options.mcpUrl.trim().length === 0) {
    throw new RangeError('Program workspace provisioning requires an MCP URL');
  }
  if (typeof options.token !== 'string' || options.token.trim().length === 0) {
    throw new RangeError('Program workspace provisioning requires a task token');
  }
  const workspacePath = resolve(options.workspacePath);
  const platform = options.platform ?? process.platform;
  const skillPath = join(workspacePath, PROGRAM_AUTHORING_SKILL_RELATIVE_PATH);
  const binDir = join(workspacePath, PROGRAM_AUTHORING_BIN_RELATIVE_PATH);
  const shimPath = join(binDir, platform === 'win32' ? 'ophinion.cmd' : 'ophinion');
  const cliEntry = resolveProgramCliEntry(options.cliEntry);

  await mkdir(dirname(skillPath), { recursive: true, mode: 0o700 });
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await writeFile(skillPath, PROGRAM_AUTHORING_SKILL, { encoding: 'utf8', mode: 0o644 });
  await writeFile(shimPath, shimContents(cliEntry, platform), {
    encoding: 'utf8',
    mode: platform === 'win32' ? 0o644 : 0o755,
  });
  if (platform !== 'win32') await chmod(shimPath, 0o755);

  const existingPath = options.existingPath ?? process.env.PATH ?? '';
  const envOverrides: Record<string, string> = {
    [TASK_MCP_URL_ENV]: options.mcpUrl,
    [TASK_MCP_TOKEN_ENV]: options.token,
    PATH: `${binDir}${delimiter}${existingPath}`,
  };
  return { skillPath, shimPath, envOverrides };
}
