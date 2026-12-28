// New file (not derived from Paseo): pure `/program` argument parsing and deterministic safe
// result formatting for the daemon chat workspace source.

import {
  PROGRAM_GENERATION_ID_MAX_LENGTH,
  PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH,
  type ProgramGenerationRecord,
} from '@ophinion/protocol/program';

export const PROGRAM_GOAL_REQUIRED_REASON =
  'Describe the learning goal after /program to generate a program.';

export const PROGRAM_COMMAND_USAGE = [
  'Usage:',
  '- `/program <goal>` - generate a program from a goal in a new session',
  '- `/program [instruction]` - generate a program from this chat',
  '- `/program show [id]` - show the latest or a specific generation',
  '- `/program status [id]` - alias for show',
  '- `/program list [limit]` - list recent generations (1-50)',
  '- `/program apply [id]` - apply a ready generation',
  '- `/program reject [id]` - reject a ready generation',
  '- `/program cancel [id]` - cancel an active generation',
].join('\n');

const LIST_DEFAULT_LIMIT = 10;
const LIST_MAX_LIMIT = 50;
const MAX_LIST_LINES = 50;
const MAX_ID_LINES = 5;
const MAX_DIAGNOSTICS = 3;
const MAX_MESSAGE_LENGTH = 240;

const RESERVED_SUBCOMMANDS: Readonly<Record<string, true>> = {
  status: true,
  show: true,
  list: true,
  apply: true,
  reject: true,
  cancel: true,
};
const UNKNOWN_SUBCOMMANDS: Readonly<Record<string, true>> = {
  delete: true,
  remove: true,
  edit: true,
  update: true,
  rename: true,
  help: true,
  unknown: true,
  bogus: true,
  invalid: true,
  create: true,
  generate: true,
  run: true,
  wat: true,
  nope: true,
  unsupported: true,
  purge: true,
};

export type ProgramCommand =
  | { readonly kind: 'generate'; readonly instruction?: string }
  | { readonly kind: 'show'; readonly id?: string }
  | { readonly kind: 'status'; readonly id?: string }
  | { readonly kind: 'list'; readonly limit: number }
  | { readonly kind: 'apply'; readonly id?: string }
  | { readonly kind: 'reject'; readonly id?: string }
  | { readonly kind: 'cancel'; readonly id?: string };

export type ProgramCommandParseResult =
  | { readonly ok: true; readonly command: ProgramCommand }
  | { readonly ok: false; readonly message: string };

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function parseGenerationId(
  token: string,
): { readonly ok: true; readonly id: string } | { readonly ok: false } {
  if (
    token.length === 0 ||
    token.length > PROGRAM_GENERATION_ID_MAX_LENGTH ||
    token.trim().length === 0 ||
    hasControlChar(token)
  ) {
    return { ok: false };
  }
  return { ok: true, id: token };
}

function usageFailure(message: string): ProgramCommandParseResult {
  return { ok: false, message: `${message}\n\n${PROGRAM_COMMAND_USAGE}` };
}

function parseLimit(token: string): number | null {
  if (!/^\d{1,2}$/.test(token)) return null;
  const limit = Number(token);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX_LIMIT) return null;
  return limit;
}

function parseListCommand(tokens: readonly string[]): ProgramCommandParseResult {
  if (tokens.length > 2) return usageFailure('`/program list` accepts one optional limit.');
  if (tokens.length === 1) {
    return { ok: true, command: { kind: 'list', limit: LIST_DEFAULT_LIMIT } };
  }
  const limit = parseLimit(tokens[1] ?? '');
  if (limit === null) {
    return usageFailure(`Invalid list limit. Use an integer from 1 to ${LIST_MAX_LIMIT}.`);
  }
  return { ok: true, command: { kind: 'list', limit } };
}

function parseIdSubcommand(
  subcommand: 'status' | 'show' | 'apply' | 'reject' | 'cancel',
  tokens: readonly string[],
): ProgramCommandParseResult {
  if (tokens.length > 2) {
    return usageFailure(`\`/program ${subcommand}\` accepts one optional generation id.`);
  }
  if (tokens.length === 1) return { ok: true, command: { kind: subcommand } };
  const parsed = parseGenerationId(tokens[1] ?? '');
  if (!parsed.ok) {
    return usageFailure(
      `Invalid program generation id. Use 1-${PROGRAM_GENERATION_ID_MAX_LENGTH} printable characters without spaces.`,
    );
  }
  return { ok: true, command: { kind: subcommand, id: parsed.id } };
}

type IdSubcommand = 'status' | 'show' | 'apply' | 'reject' | 'cancel';

function isIdSubcommand(value: string): value is IdSubcommand {
  return (
    value === 'status' ||
    value === 'show' ||
    value === 'apply' ||
    value === 'reject' ||
    value === 'cancel'
  );
}

function parseInstruction(trimmed: string, first: string): ProgramCommandParseResult {
  if (UNKNOWN_SUBCOMMANDS[first.toLowerCase()] === true) {
    return usageFailure(`Unknown /program subcommand \`${first}\`.`);
  }
  if (trimmed.length > PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH) {
    return {
      ok: false,
      message: `Instruction is too long. Use at most ${PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH} characters.`,
    };
  }
  if (trimmed.includes('\u0000')) {
    return { ok: false, message: 'Instruction contains unsupported characters.' };
  }
  return { ok: true, command: { kind: 'generate', instruction: trimmed } };
}

/** Parses `/program` arguments without touching the daemon; malformed arguments fail locally. */
export function parseProgramCommandArgs(args: string): ProgramCommandParseResult {
  const trimmed = args.trim();
  if (trimmed.length === 0) return { ok: true, command: { kind: 'generate' } };
  const tokens = trimmed.split(/\s+/);
  const first = tokens[0] ?? '';
  if (RESERVED_SUBCOMMANDS[first] !== true) return parseInstruction(trimmed, first);
  if (first === 'list') return parseListCommand(tokens);
  if (isIdSubcommand(first)) return parseIdSubcommand(first, tokens);
  return usageFailure(`Unknown /program subcommand \`${first}\`.`);
}

function boundText(value: string, maxLength: number): string {
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned.length <= maxLength ? cleaned : `${cleaned.slice(0, maxLength - 1)}…`;
}

function sourceLabel(record: ProgramGenerationRecord): string {
  const { source } = record;
  if (source.kind === 'chat') {
    return source.chatSessionId ? `chat (${boundText(source.chatSessionId, 64)})` : 'chat';
  }
  if (source.kind === 'material') {
    return source.title ? `material (${boundText(source.title, 64)})` : 'material';
  }
  return 'goal';
}

function idListLine(label: string, ids: readonly string[]): string | null {
  if (ids.length === 0) return null;
  const shown = ids.slice(0, MAX_ID_LINES).map((id) => boundText(id, 64));
  const remainder = ids.length - shown.length;
  const suffix = remainder > 0 ? ` (+${remainder} more)` : '';
  return `- ${label}: ${shown.join(', ')}${suffix}`;
}

function appendDiffLines(lines: string[], record: ProgramGenerationRecord): void {
  if (record.diff !== undefined) {
    const { summary } = record.diff;
    lines.push(
      `- Concepts: created ${summary.created}, updated ${summary.updated}, unchanged ${summary.unchanged}, prerequisites changed ${summary.prerequisitesChanged}`,
    );
    for (const [label, ids] of [
      ['Created', record.diff.created],
      ['Updated', record.diff.updated],
      ['Prerequisite changes', record.diff.prerequisitesChanged],
    ] as const) {
      const line = idListLine(label, ids);
      if (line !== null) lines.push(line);
    }
    return;
  }
  if (record.document !== undefined) {
    lines.push(`- Concepts: ${record.document.concepts.length}`);
  }
}

function appendDiagnosticLines(lines: string[], record: ProgramGenerationRecord): void {
  const diagnostics = record.diagnostics;
  if (diagnostics === undefined || diagnostics.length === 0) return;
  lines.push(`- Diagnostics: ${diagnostics.length}`);
  for (const diagnostic of diagnostics.slice(0, MAX_DIAGNOSTICS)) {
    const path = boundText(diagnostic.path, 96);
    const message = boundText(diagnostic.message, MAX_MESSAGE_LENGTH);
    lines.push(`  - \`${diagnostic.code}\` ${path}: ${message}`);
  }
  const remainder = diagnostics.length - MAX_DIAGNOSTICS;
  if (remainder > 0) lines.push(`  - ${remainder} more`);
}

function nextStepLine(record: ProgramGenerationRecord): string | null {
  if (record.status === 'ready') {
    return `Next: \`/program apply ${record.id}\` or \`/program reject ${record.id}\`.`;
  }
  if (record.status === 'failed') {
    return 'Next: run `/program <goal>` or `/program [instruction]` to try again or `/program list` to review generations.';
  }
  if (record.status === 'queued' || record.status === 'running') {
    return `Next: \`/program show ${record.id}\` or \`/program cancel ${record.id}\`.`;
  }
  return null;
}

/** Formats one generation record as concise deterministic markdown without raw document JSON. */
export function formatProgramGeneration(record: ProgramGenerationRecord): string {
  const lines: string[] = [
    `**Program generation** \`${boundText(record.id, PROGRAM_GENERATION_ID_MAX_LENGTH)}\``,
    `- Status: ${record.status}`,
    `- Source: ${sourceLabel(record)}`,
    `- Attempts: ${record.attempts}/${record.maxAttempts}`,
  ];
  if (record.instruction !== undefined) {
    lines.push(`- Instruction: ${boundText(record.instruction, 160)}`);
  }
  appendDiffLines(lines, record);
  appendDiagnosticLines(lines, record);
  if (record.error !== undefined) {
    const code = boundText(record.error.code, 96);
    const message = boundText(record.error.message, MAX_MESSAGE_LENGTH);
    lines.push(`- Error: \`${code}\`: ${message}`);
  }
  if (
    record.status === 'applied' &&
    record.appliedSyncId !== undefined &&
    record.appliedSyncId !== null
  ) {
    lines.push(`- Applied sync: ${record.appliedSyncId}`);
  }
  const next = nextStepLine(record);
  if (next !== null) lines.push(next);
  return lines.join('\n');
}

function compactGenerationLine(record: ProgramGenerationRecord): string {
  const parts = [
    `- \`${boundText(record.id, PROGRAM_GENERATION_ID_MAX_LENGTH)}\``,
    record.status,
    sourceLabel(record),
  ];
  if (record.diff !== undefined) {
    const { summary } = record.diff;
    parts.push(
      `created ${summary.created}, updated ${summary.updated}, unchanged ${summary.unchanged}, req ${summary.prerequisitesChanged}`,
    );
  }
  return parts.join(' · ');
}

/** Formats recent generation records as a bounded compact markdown list. */
export function formatProgramGenerationList(records: readonly ProgramGenerationRecord[]): string {
  if (records.length === 0) return 'No program generations yet.';
  const shown = records.slice(0, MAX_LIST_LINES);
  const lines = [`Program generations (${records.length}):`];
  for (const record of shown) lines.push(compactGenerationLine(record));
  const remainder = records.length - shown.length;
  if (remainder > 0) lines.push(`- ${remainder} more`);
  return lines.join('\n');
}

export function formatProgramCommandError(reason: string): string {
  return `Program command failed: ${boundText(reason, MAX_MESSAGE_LENGTH)}`;
}

export function formatProgramNotFound(generationId?: string): string {
  return generationId === undefined
    ? 'No program generation was found.'
    : `Program generation \`${boundText(generationId, PROGRAM_GENERATION_ID_MAX_LENGTH)}\` was not found.`;
}

export function formatNoReadyProgramGeneration(action: 'apply' | 'reject'): string {
  return action === 'apply'
    ? 'No ready program generation to apply.'
    : 'No ready program generation to reject.';
}

export function formatNoActiveProgramGeneration(): string {
  return 'No active program generation to cancel.';
}
