import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  PROGRAM_AUTHORING_ENV,
  PROGRAM_AUTHORING_SKILL,
  PROGRAM_AUTHORING_TOOLS,
  PROGRAM_TASK_MCP_URL_ENV,
  PROGRAM_TASK_TOKEN_ENV,
} from '@ophinion/program';

describe('shipped program authoring skill', () => {
  test('matches the shared constant and is included in the CLI package metadata', async () => {
    const skillPath = fileURLToPath(new URL('../skill/SKILL.md', import.meta.url));
    const skill = await readFile(skillPath, 'utf8');
    expect(skill).toBe(PROGRAM_AUTHORING_SKILL);
    expect(skill).toContain('ophinion program lint');
    expect(skill).toContain('ophinion program check');
    expect(skill).toContain('ophinion program apply');
    expect(skill).toContain('OPHINION_TASK_MCP_URL');
    expect(skill).toContain('OPHINION_TASK_TOKEN');
    expect(skill).toContain('daemon.db');
    expect(skill).toContain('Never read, parse or write');

    const packagePath = fileURLToPath(new URL('../package.json', import.meta.url));
    const packageJson = JSON.parse(await readFile(packagePath, 'utf8')) as {
      files?: unknown;
    };
    expect(packageJson.files).toEqual(['dist', 'skill']);
  });

  test('exports task-mode environment and tool-name constants used by docs and tests', async () => {
    expect(PROGRAM_TASK_MCP_URL_ENV).toBe('OPHINION_TASK_MCP_URL');
    expect(PROGRAM_TASK_TOKEN_ENV).toBe('OPHINION_TASK_TOKEN');
    expect(PROGRAM_AUTHORING_ENV).toEqual({
      mcpUrl: 'OPHINION_TASK_MCP_URL',
      token: 'OPHINION_TASK_TOKEN',
    });
    expect(PROGRAM_AUTHORING_TOOLS).toEqual({
      check: { daemon: 'program.check', wire: 'core_program_check' },
      apply: { daemon: 'program.apply', wire: 'core_program_apply' },
      export: { daemon: 'program.export', wire: 'core_program_export' },
      graph: { daemon: 'program.graph', wire: 'core_program_graph' },
    });

    const docsPath = fileURLToPath(new URL('../../../docs/program-authoring.md', import.meta.url));
    const docs = await readFile(docsPath, 'utf8');
    expect(docs).toContain(PROGRAM_TASK_MCP_URL_ENV);
    expect(docs).toContain(PROGRAM_TASK_TOKEN_ENV);
    expect(docs).toContain('packages/cli/skill/SKILL.md');
    expect(docs).toContain('program.authoring');
    for (const tool of Object.values(PROGRAM_AUTHORING_TOOLS)) {
      expect(docs).toContain(tool.wire);
      expect(docs).toContain(tool.daemon);
    }
  });
});
