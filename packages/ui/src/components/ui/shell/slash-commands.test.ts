import { describe, expect, test } from 'vitest';

import {
  CORE_SLASH_COMMANDS,
  filterSlashCommands,
  insertSlashCommand,
  moveSlashCommandSelection,
  parseSlashCommand,
  slashCommandQuery,
  studySlashAction,
  type SlashCommandDefinition,
} from './slash-commands';

const PROGRAM = CORE_SLASH_COMMANDS[0]!;
const EXTRA: SlashCommandDefinition = {
  name: 'program-review',
  description: 'Review a program proposal',
  usage: '/program-review [id]',
};
const COMMANDS: readonly SlashCommandDefinition[] = [PROGRAM, EXTRA];

describe('slashCommandQuery', () => {
  test('opens for a leading slash command token with no whitespace', () => {
    expect(slashCommandQuery('/')).toEqual({ query: '', open: true });
    expect(slashCommandQuery('/foo')).toEqual({ query: 'foo', open: true });
    expect(slashCommandQuery('/pr')).toEqual({ query: 'pr', open: true });
    expect(slashCommandQuery('/program')).toEqual({ query: 'program', open: true });
  });

  test('closes for an empty draft, arguments, whitespace or non-leading slashes', () => {
    expect(slashCommandQuery('')).toEqual({ query: '', open: false });
    expect(slashCommandQuery('/program ')).toEqual({ query: '', open: false });
    expect(slashCommandQuery('/program focus')).toEqual({ query: '', open: false });
    expect(slashCommandQuery('/foo\nbar')).toEqual({ query: '', open: false });
    expect(slashCommandQuery('/foo\tbar')).toEqual({ query: '', open: false });
    expect(slashCommandQuery(' /program')).toEqual({ query: '', open: false });
    expect(slashCommandQuery('hello /program')).toEqual({ query: '', open: false });
  });
});

describe('filterSlashCommands', () => {
  test('returns every command for an empty query and prefix matches otherwise', () => {
    expect(filterSlashCommands(COMMANDS, '').map((command) => command.name)).toEqual([
      'program',
      'program-review',
    ]);
    expect(filterSlashCommands(COMMANDS, 'pr').map((command) => command.name)).toEqual([
      'program',
      'program-review',
    ]);
    expect(filterSlashCommands(COMMANDS, 'program-r').map((command) => command.name)).toEqual([
      'program-review',
    ]);
  });

  test('matches prefixes case-insensitively and deterministically', () => {
    expect(filterSlashCommands(COMMANDS, 'PRO').map((command) => command.name)).toEqual([
      'program',
      'program-review',
    ]);
    expect(filterSlashCommands(COMMANDS, 'nomatch')).toEqual([]);
    expect(filterSlashCommands(COMMANDS, 'rogram')).toEqual([]);
  });
});

describe('insertSlashCommand', () => {
  test('replaces the command token with the command and a trailing space', () => {
    expect(insertSlashCommand('/pr', PROGRAM)).toBe('/program ');
    expect(insertSlashCommand('/', EXTRA)).toBe('/program-review ');
  });
});

describe('moveSlashCommandSelection', () => {
  test('wraps in both directions and stays at zero without options', () => {
    expect(moveSlashCommandSelection(0, 1, 2)).toBe(1);
    expect(moveSlashCommandSelection(1, 1, 2)).toBe(0);
    expect(moveSlashCommandSelection(0, -1, 2)).toBe(1);
    expect(moveSlashCommandSelection(1, -1, 2)).toBe(0);
    expect(moveSlashCommandSelection(0, 1, 0)).toBe(0);
  });
});

describe('parseSlashCommand', () => {
  test('parses a registered command with optional trimmed arguments', () => {
    expect(parseSlashCommand('/program')).toMatchObject({
      command: PROGRAM,
      args: '',
    });
    expect(parseSlashCommand('/program focus on interview fundamentals')).toMatchObject({
      command: PROGRAM,
      args: 'focus on interview fundamentals',
    });
    expect(parseSlashCommand('  /program   apply 42  ')).toMatchObject({
      command: PROGRAM,
      args: 'apply 42',
    });
    expect(parseSlashCommand('/program multi\nline')).toMatchObject({
      command: PROGRAM,
      args: 'multi\nline',
    });
  });

  test('returns null for unknown, partial, unregistered or non-leading slash text', () => {
    expect(parseSlashCommand('/foo')).toBeNull();
    expect(parseSlashCommand('/programfoo')).toBeNull();
    expect(parseSlashCommand('/pro')).toBeNull();
    expect(parseSlashCommand('program')).toBeNull();
    expect(parseSlashCommand('/PROGRAM')).toBeNull();
    expect(parseSlashCommand('/program', [EXTRA])).toBeNull();
  });

  test('uses an explicit command list when provided', () => {
    expect(parseSlashCommand('/program-review 7', COMMANDS)).toMatchObject({
      command: EXTRA,
      args: '7',
    });
  });
});

describe('study slash commands', () => {
  test('registers direct study commands after /program for discovery', () => {
    expect(CORE_SLASH_COMMANDS.map((command) => command.name)).toEqual([
      'program',
      'learn',
      'next',
      'review',
      'placement',
    ]);
    expect(filterSlashCommands(CORE_SLASH_COMMANDS, 're').map((command) => command.name)).toEqual([
      'review',
    ]);
    expect(filterSlashCommands(CORE_SLASH_COMMANDS, 'pl').map((command) => command.name)).toEqual([
      'placement',
    ]);
  });

  test('parses every study command and maps it to its action', () => {
    expect(parseSlashCommand('/learn')).toMatchObject({
      command: { name: 'learn' },
      args: '',
    });
    expect(parseSlashCommand('/next')).toMatchObject({
      command: { name: 'next' },
      args: '',
    });
    expect(parseSlashCommand('/review')).toMatchObject({
      command: { name: 'review' },
      args: '',
    });
    expect(parseSlashCommand('/placement')).toMatchObject({
      command: { name: 'placement' },
      args: '',
    });
    expect(studySlashAction('learn')).toBe('learn');
    expect(studySlashAction('next')).toBe('next');
    expect(studySlashAction('review')).toBe('review');
    expect(studySlashAction('placement')).toBe('placement');
  });

  test('leaves unknown commands, program and argument text outside direct study actions', () => {
    expect(parseSlashCommand('/notes')).toBeNull();
    expect(studySlashAction('program')).toBeNull();
    expect(studySlashAction('notes')).toBeNull();
    expect(parseSlashCommand('/review focus')?.args).toBe('focus');
  });
});
