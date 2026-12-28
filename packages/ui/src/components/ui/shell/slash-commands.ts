// New file (not derived from Paseo): shared composer slash-command primitives.

export interface SlashCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly usage: string;
}

export interface SlashCommandQuery {
  readonly query: string;
  readonly open: boolean;
}

export interface ParsedSlashCommand {
  readonly command: SlashCommandDefinition;
  readonly args: string;
}

export const CORE_SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
  {
    name: 'program',
    description: 'Generate a learning program from a goal or this chat',
    usage: '/program <goal | instruction>',
  },
  {
    name: 'learn',
    description: 'Start or continue learning',
    usage: '/learn',
  },
  {
    name: 'next',
    description: 'Study the next eligible concept',
    usage: '/next',
  },
  {
    name: 'review',
    description: 'Review due concepts only',
    usage: '/review',
  },
  {
    name: 'placement',
    description: 'Check your level with a diagnostic assessment',
    usage: '/placement',
  },
];

export const STUDY_SLASH_ACTIONS = ['learn', 'next', 'review', 'placement'] as const;

export type StudySlashAction = (typeof STUDY_SLASH_ACTIONS)[number];

/** Maps a registered study command name to its direct study action, before any model checks. */
export function studySlashAction(name: string): StudySlashAction | null {
  for (const action of STUDY_SLASH_ACTIONS) {
    if (action === name) return action;
  }
  return null;
}

function firstWhitespaceIndex(value: string): number {
  for (let index = 0; index < value.length; index += 1) {
    if (/\s/.test(value[index] ?? '')) return index;
  }
  return -1;
}

/** Opens the palette only while the draft is one leading slash command token with no whitespace. */
export function slashCommandQuery(draft: string): SlashCommandQuery {
  if (!draft.startsWith('/')) return { query: '', open: false };
  const query = draft.slice(1);
  if (firstWhitespaceIndex(query) !== -1) return { query: '', open: false };
  return { query, open: true };
}

/** Keeps commands whose names start with the typed prefix, ignoring case. */
export function filterSlashCommands(
  commands: readonly SlashCommandDefinition[],
  query: string,
): SlashCommandDefinition[] {
  const prefix = query.trim().toLowerCase();
  if (prefix.length === 0) return [...commands];
  return commands.filter((command) => command.name.toLowerCase().startsWith(prefix));
}

/** Replaces the command token with the selected command and a trailing space. */
export function insertSlashCommand(draft: string, command: SlashCommandDefinition): string {
  return `/${command.name} `;
}

/** Wraps palette selection movement across the available options. */
export function moveSlashCommandSelection(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  const normalized = ((current % count) + count) % count;
  return (((normalized + delta) % count) + count) % count;
}

/** Parses a complete registered command token and its trimmed arguments. */
export function parseSlashCommand(
  draft: string,
  commands: readonly SlashCommandDefinition[] = CORE_SLASH_COMMANDS,
): ParsedSlashCommand | null {
  const trimmed = draft.trim();
  if (!trimmed.startsWith('/')) return null;
  const body = trimmed.slice(1);
  if (body.length === 0) return null;
  const splitIndex = firstWhitespaceIndex(body);
  const name = splitIndex === -1 ? body : body.slice(0, splitIndex);
  const command = commands.find((candidate) => candidate.name === name);
  if (command === undefined) return null;
  const args = splitIndex === -1 ? '' : body.slice(splitIndex).trim();
  return { command, args };
}
