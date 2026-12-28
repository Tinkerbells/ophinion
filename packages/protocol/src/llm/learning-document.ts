// Zero-Zod learning document contract and readable projections. Clients, plugin hosts and the
// daemon import this module at startup, so it must never import zod or any other runtime module.

export const LEARNING_DOCUMENT_VERSION = 1 as const;
export type LearningDocumentVersion = typeof LEARNING_DOCUMENT_VERSION;

/** Serialized UTF-8 cap for one normalized document. */
export const LEARNING_DOCUMENT_MAX_BYTES = 32 * 1024;
/** Document root plus blocks, options and targets. */
export const LEARNING_DOCUMENT_MAX_NODES = 64;
export const LEARNING_DOCUMENT_MAX_DEPTH = 6;
export const LEARNING_DOCUMENT_OCCURRENCE_ID_MAX_LENGTH = 128;
export const LEARNING_DOCUMENT_BLOCK_ID_MAX_LENGTH = 128;
export const LEARNING_OPTION_ID_MAX_LENGTH = 128;
export const LEARNING_BLOCK_LABEL_MAX_LENGTH = 4096;
export const LEARNING_BLOCK_TEXT_MAX_LENGTH = 4096;
export const LEARNING_OPTION_LABEL_MAX_LENGTH = 4096;
export const LEARNING_BLOCK_OPTIONS_MIN = 2;
export const LEARNING_BLOCK_OPTIONS_MAX = 8;
/** Short input responses share the composer; extended answers allow a longer reply. */
export const LEARNING_INPUT_MAX_LENGTH = 256;
export const LEARNING_ANSWER_MAX_LENGTH = 4096;
export const LEARNING_WIDGET_OWNER_MAX_LENGTH = 64;
export const LEARNING_WIDGET_NAME_MAX_LENGTH = 64;
export const LEARNING_WIDGET_ID_MAX_LENGTH = 160;
export const LEARNING_WIDGETS_MAX_COUNT = 32;

export const LEARNING_BLOCK_KINDS = [
  'markdown',
  'example',
  'hint',
  'reveal',
  'submit',
  'continue',
  'input',
  'answer',
  'choice',
  'multiChoice',
  'ordering',
  'matching',
  'codeTrace',
] as const;
export type LearningBlockKind = (typeof LEARNING_BLOCK_KINDS)[number];

export interface LearningOption {
  id: string;
  label: string;
}

export interface LearningWidgetRef {
  owner: string;
  name: string;
  version: typeof LEARNING_DOCUMENT_VERSION;
}

interface LearningBlockBase {
  id: string;
}

export interface LearningMarkdownBlock extends LearningBlockBase {
  kind: 'markdown';
  text: string;
}

export interface LearningExampleBlock extends LearningBlockBase {
  kind: 'example';
  text: string;
}

export interface LearningHintBlock extends LearningBlockBase {
  kind: 'hint';
}

export interface LearningRevealBlock extends LearningBlockBase {
  kind: 'reveal';
}

export interface LearningSubmitBlock extends LearningBlockBase {
  kind: 'submit';
}

export interface LearningContinueBlock extends LearningBlockBase {
  kind: 'continue';
}

export interface LearningInputBlock extends LearningBlockBase {
  kind: 'input';
  label: string;
}

export interface LearningAnswerBlock extends LearningBlockBase {
  kind: 'answer';
  label: string;
}

export interface LearningChoiceBlock extends LearningBlockBase {
  kind: 'choice';
  label: string;
  options: LearningOption[];
}

export interface LearningMultiChoiceBlock extends LearningBlockBase {
  kind: 'multiChoice';
  label: string;
  options: LearningOption[];
}

export interface LearningOrderingBlock extends LearningBlockBase {
  kind: 'ordering';
  label: string;
  options: LearningOption[];
  widget: LearningWidgetRef;
}

export interface LearningMatchingBlock extends LearningBlockBase {
  kind: 'matching';
  label: string;
  options: LearningOption[];
  targets: LearningOption[];
  widget: LearningWidgetRef;
}

export interface LearningCodeTraceBlock extends LearningBlockBase {
  kind: 'codeTrace';
  label: string;
  text: string;
  widget: LearningWidgetRef;
}

export type LearningBlock =
  | LearningMarkdownBlock
  | LearningExampleBlock
  | LearningHintBlock
  | LearningRevealBlock
  | LearningSubmitBlock
  | LearningContinueBlock
  | LearningInputBlock
  | LearningAnswerBlock
  | LearningChoiceBlock
  | LearningMultiChoiceBlock
  | LearningOrderingBlock
  | LearningMatchingBlock
  | LearningCodeTraceBlock;

/** Normalized Exercise root: ordered blocks with no nested Exercise. */
export interface LearningDocument {
  version: typeof LEARNING_DOCUMENT_VERSION;
  occurrenceId: string;
  blocks: LearningBlock[];
}

type SelectionBlock =
  LearningChoiceBlock | LearningMultiChoiceBlock | LearningOrderingBlock | LearningMatchingBlock;

function nonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validOptions(value: unknown): value is LearningOption[] {
  if (!Array.isArray(value)) return false;
  if (value.length < LEARNING_BLOCK_OPTIONS_MIN || value.length > LEARNING_BLOCK_OPTIONS_MAX) {
    return false;
  }
  const seen = new Set<string>();
  for (const option of value) {
    if (typeof option !== 'object' || option === null) return false;
    const { id, label } = option as Partial<LearningOption>;
    if (!nonBlankString(id) || !nonBlankString(label) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function validSelection(selection: readonly string[]): selection is readonly string[] {
  if (!Array.isArray(selection) || selection.length === 0) return false;
  const seen = new Set<string>();
  for (const id of selection) {
    if (!nonBlankString(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

function responseBlock(document: LearningDocument): SelectionBlock | undefined {
  if (document.version !== LEARNING_DOCUMENT_VERSION || !Array.isArray(document.blocks)) {
    return undefined;
  }
  let found: SelectionBlock | undefined;
  for (const block of document.blocks) {
    if (
      block.kind !== 'choice' &&
      block.kind !== 'multiChoice' &&
      block.kind !== 'ordering' &&
      block.kind !== 'matching'
    ) {
      continue;
    }
    if (found !== undefined) return undefined;
    found = block;
  }
  return found;
}

function readable(result: string): string | undefined {
  return result.length > 0 && result.length <= LEARNING_ANSWER_MAX_LENGTH ? result : undefined;
}

function numberedOption(index: number, label: string): string {
  return `${index + 1}. ${label}`;
}

function optionIndexes(
  options: readonly LearningOption[],
  selection: readonly string[],
): number[] | undefined {
  const indexes = selection.map((id) => options.findIndex((option) => option.id === id));
  return indexes.some((index) => index < 0) ? undefined : indexes;
}

function choiceAnswer(
  block: LearningChoiceBlock,
  selection: readonly string[],
): string | undefined {
  if (selection.length !== 1) return undefined;
  const indexes = optionIndexes(block.options, selection);
  if (indexes === undefined) return undefined;
  const index = indexes[0]!;
  return readable(numberedOption(index, block.options[index]!.label));
}

function multiChoiceAnswer(
  block: LearningMultiChoiceBlock,
  selection: readonly string[],
): string | undefined {
  const indexes = optionIndexes(block.options, selection);
  if (indexes === undefined) return undefined;
  indexes.sort((left, right) => left - right);
  return readable(
    indexes.map((index) => numberedOption(index, block.options[index]!.label)).join('\n'),
  );
}

function orderingAnswer(
  block: LearningOrderingBlock,
  selection: readonly string[],
): string | undefined {
  if (selection.length !== block.options.length) return undefined;
  const indexes = optionIndexes(block.options, selection);
  if (indexes === undefined) return undefined;
  return readable(
    indexes
      .map((index, position) => numberedOption(position, block.options[index]!.label))
      .join('\n'),
  );
}

function matchingAnswer(
  block: LearningMatchingBlock,
  selection: readonly string[],
): string | undefined {
  if (!validOptions(block.targets) || block.targets.length !== block.options.length) {
    return undefined;
  }
  if (selection.length !== block.options.length) return undefined;
  const targetIndexes = optionIndexes(block.targets, selection);
  if (targetIndexes === undefined) return undefined;
  return readable(
    block.options
      .map(
        (left, index) =>
          `${numberedOption(index, left.label)} -> ${numberedOption(
            targetIndexes[index]!,
            block.targets[targetIndexes[index]!]!.label,
          )}`,
      )
      .join('\n'),
  );
}

/**
 * Canonical readable answer derived from opaque option IDs. Returns undefined for an invalid
 * selection: unknown, duplicate, incomplete or non-permutation IDs, no selection response group,
 * or a derived answer beyond the stored answer cap.
 */
export function learningAnswer(
  document: LearningDocument,
  selection: readonly string[],
): string | undefined {
  if (!validSelection(selection)) return undefined;
  const block = responseBlock(document);
  if (block === undefined || !validOptions(block.options)) return undefined;

  switch (block.kind) {
    case 'choice':
      return choiceAnswer(block, selection);
    case 'multiChoice':
      return multiChoiceAnswer(block, selection);
    case 'ordering':
      return orderingAnswer(block, selection);
    case 'matching':
      return matchingAnswer(block, selection);
  }
}

/**
 * Readable inert fallback and copy output for a document. Includes block labels, text and option
 * labels in reading order; never includes occurrence, block, option or target IDs, widget refs or
 * hidden grading data.
 */
export function learningDocumentText(document: LearningDocument): string {
  const sections: string[] = [];
  for (const block of document.blocks) {
    switch (block.kind) {
      case 'markdown':
      case 'example':
        sections.push(block.text);
        break;
      case 'hint':
        sections.push('Hint');
        break;
      case 'reveal':
        sections.push('Reveal reference');
        break;
      case 'submit':
        sections.push('Submit');
        break;
      case 'continue':
        sections.push('Continue');
        break;
      case 'input':
      case 'answer':
        sections.push(block.label);
        break;
      case 'choice':
      case 'multiChoice':
      case 'ordering':
        sections.push(
          [
            block.label,
            ...block.options.map((option, index) => numberedOption(index, option.label)),
          ].join('\n'),
        );
        break;
      case 'matching':
        sections.push(
          [
            block.label,
            ...block.options.map((option, index) => `Left ${numberedOption(index, option.label)}`),
            ...block.targets.map(
              (target, index) => `Target ${numberedOption(index, target.label)}`,
            ),
          ].join('\n'),
        );
        break;
      case 'codeTrace':
        sections.push(`${block.label}\n${block.text}`);
        break;
    }
  }
  return sections.join('\n\n');
}
