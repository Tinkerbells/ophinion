import { describe, expect, test } from 'vitest';
import type { ProgramGenerationRecord } from '@ophinion/protocol/program';
import {
  PROGRAM_COMMAND_USAGE,
  PROGRAM_GOAL_REQUIRED_REASON,
  formatNoActiveProgramGeneration,
  formatNoReadyProgramGeneration,
  formatProgramCommandError,
  formatProgramGeneration,
  formatProgramGenerationList,
  formatProgramNotFound,
  parseProgramCommandArgs,
} from './program-generation-commands';

const document: NonNullable<ProgramGenerationRecord['document']> = {
  schemaVersion: 1,
  program: 'interview-prep',
  concepts: [
    { id: 'scope', title: 'Scope', topic: 'javascript', prerequisites: [] },
    { id: 'closures', title: 'Closures', topic: 'javascript', prerequisites: ['scope'] },
  ],
};

const diff: NonNullable<ProgramGenerationRecord['diff']> = {
  concepts: [
    {
      id: 'closures',
      status: 'updated',
      fields: {},
      prerequisites: { added: ['scope'], removed: [] },
    },
    {
      id: 'scope',
      status: 'created',
      fields: {},
      prerequisites: { added: [], removed: [] },
    },
  ],
  created: ['scope'],
  updated: ['closures'],
  unchanged: [],
  prerequisitesChanged: ['closures'],
  summary: { created: 1, updated: 1, unchanged: 0, prerequisitesChanged: 1 },
};

function generation(overrides: Partial<ProgramGenerationRecord> = {}): ProgramGenerationRecord {
  return {
    id: 'generation-1',
    source: { kind: 'chat', chatSessionId: 'session-1' },
    status: 'ready',
    attempts: 1,
    maxAttempts: 2,
    document,
    diff,
    createdAt: '2026-12-26T12:00:00.000Z',
    updatedAt: '2026-12-26T12:00:00.000Z',
    ...overrides,
  };
}

describe('parseProgramCommandArgs', () => {
  test('treats empty and ordinary text as generation instructions', () => {
    expect(parseProgramCommandArgs('')).toEqual({
      ok: true,
      command: { kind: 'generate' },
    });
    expect(parseProgramCommandArgs('  focus on interview fundamentals  ')).toEqual({
      ok: true,
      command: { kind: 'generate', instruction: 'focus on interview fundamentals' },
    });
  });

  test('parses all reserved subcommands with optional ids and limits', () => {
    expect(parseProgramCommandArgs('show')).toEqual({ ok: true, command: { kind: 'show' } });
    expect(parseProgramCommandArgs('show generation-1')).toEqual({
      ok: true,
      command: { kind: 'show', id: 'generation-1' },
    });
    expect(parseProgramCommandArgs('status generation-2')).toEqual({
      ok: true,
      command: { kind: 'status', id: 'generation-2' },
    });
    expect(parseProgramCommandArgs('list')).toEqual({
      ok: true,
      command: { kind: 'list', limit: 10 },
    });
    expect(parseProgramCommandArgs('list 50')).toEqual({
      ok: true,
      command: { kind: 'list', limit: 50 },
    });
    expect(parseProgramCommandArgs('apply')).toEqual({ ok: true, command: { kind: 'apply' } });
    expect(parseProgramCommandArgs('apply generation-1')).toEqual({
      ok: true,
      command: { kind: 'apply', id: 'generation-1' },
    });
    expect(parseProgramCommandArgs('reject generation-1')).toEqual({
      ok: true,
      command: { kind: 'reject', id: 'generation-1' },
    });
    expect(parseProgramCommandArgs('cancel generation-1')).toEqual({
      ok: true,
      command: { kind: 'cancel', id: 'generation-1' },
    });
  });

  test('rejects malformed ids, limits, extra tokens and unknown subcommands locally', () => {
    const malformed = [
      'show bad\nid',
      'apply bad\u0001id',
      `apply ${'g'.repeat(129)}`,
      'list 0',
      'list 51',
      'list 1.5',
      'list 10 extra',
      'show one two',
      'delete generation-1',
      'help',
    ];
    for (const args of malformed) {
      const result = parseProgramCommandArgs(args);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain('/program [instruction]');
        expect(result.message).toContain('/program show [id]');
        expect(result.message).toContain('/program list [limit]');
        expect(result.message).toContain('/program apply [id]');
        expect(result.message).toContain('/program reject [id]');
        expect(result.message).toContain('/program cancel [id]');
      }
    }
  });

  test('bounds instructions and rejects NUL characters', () => {
    const tooLong = parseProgramCommandArgs('x'.repeat(4001));
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.message).toContain('at most 4000');
    expect(parseProgramCommandArgs('valid\u0000text').ok).toBe(false);
  });
});

describe('program generation formatting', () => {
  test('formats a ready proposal with counts, capped ids and next commands', () => {
    const text = formatProgramGeneration(generation());
    expect(text).toContain('generation-1');
    expect(text).toContain('Status: ready');
    expect(text).toContain('Source: chat (session-1)');
    expect(text).toContain('Attempts: 1/2');
    expect(text).toContain('Concepts: created 1, updated 1, unchanged 0, prerequisites changed 1');
    expect(text).toContain('Created: scope');
    expect(text).toContain('Updated: closures');
    expect(text).toContain('Next: `/program apply generation-1`');
    expect(text).not.toContain('"schemaVersion"');
    expect(text).not.toContain('"prerequisites"');
  });

  test('caps created and updated ids and reports diagnostics and errors safely', () => {
    const many = Array.from({ length: 8 }, (_, index) => `concept-${index}`);
    const failed = generation({
      status: 'failed',
      diff: {
        ...diff,
        created: many,
        updated: many,
        summary: { created: 8, updated: 8, unchanged: 0, prerequisitesChanged: 0 },
      },
      diagnostics: Array.from({ length: 5 }, (_, index) => ({
        code: 'program.invalid_document' as const,
        message: `diagnostic ${index}\nwith lines ${'x'.repeat(400)}`,
        path: `concepts[${index}]`,
      })),
      error: {
        code: 'program_invalid_output',
        message: `raw error token=abc ${'y'.repeat(400)}`,
        retryable: false,
      },
    });
    const text = formatProgramGeneration(failed);
    expect(text).toContain(
      'Created: concept-0, concept-1, concept-2, concept-3, concept-4 (+3 more)',
    );
    expect(text).toContain('Diagnostics: 5');
    expect(text).toContain('concepts[0]');
    expect(text).toContain('2 more');
    expect(text).toContain('Error: `program_invalid_output`');
    expect(text).toContain('Next: run `/program <goal>` or `/program [instruction]`');
    expect(text).not.toContain('diagnostic 3');
    expect(text).not.toContain('\nwith lines');
    expect(text.length).toBeLessThan(2000);
  });

  test('includes applied sync id and compact list output', () => {
    const applied = formatProgramGeneration(generation({ status: 'applied', appliedSyncId: 42 }));
    expect(applied).toContain('Status: applied');
    expect(applied).toContain('Applied sync: 42');
    expect(formatProgramGenerationList([])).toBe('No program generations yet.');
    const list = formatProgramGenerationList([
      generation(),
      generation({ id: 'generation-2', status: 'failed', source: { kind: 'goal' } }),
    ]);
    expect(list).toContain('Program generations (2):');
    expect(list).toContain('`generation-1` · ready · chat (session-1)');
    expect(list).toContain('created 1, updated 1, unchanged 0, req 1');
    expect(list).toContain('`generation-2` · failed · goal');
  });

  test('formats safe fixed errors without newlines or secrets beyond the bound', () => {
    expect(formatProgramGenerationList([])).toBe('No program generations yet.');
    expect(formatProgramNotFound('generation-1')).toContain('generation-1');
    expect(formatProgramNotFound()).toContain('No program generation');
    expect(formatNoReadyProgramGeneration('apply')).toBe('No ready program generation to apply.');
    expect(formatNoReadyProgramGeneration('reject')).toBe('No ready program generation to reject.');
    expect(formatNoActiveProgramGeneration()).toBe('No active program generation to cancel.');
    const error = formatProgramCommandError('line one\nline two token=abc ' + 'z'.repeat(400));
    expect(error.startsWith('Program command failed: ')).toBe(true);
    expect(error).not.toContain('\n');
    expect(error.length).toBeLessThan(300);
    expect(PROGRAM_GOAL_REQUIRED_REASON).toContain('Describe the learning goal');
    expect(PROGRAM_COMMAND_USAGE).toContain('/program status [id]');
    expect(PROGRAM_COMMAND_USAGE).toContain('/program <goal>');
  });
});
