// Pure adaptive-exercise state transitions. No storage, idempotency, evidence recording or model
// calls live here: the session service persists the returned activity and confirms one attempt per
// final assessment.

import { createHash } from 'node:crypto';
import {
  EXERCISE_ANSWER_MAX_LENGTH,
  EXERCISE_DERIVED_ANSWER_MAX_LENGTH,
  EXERCISE_FEEDBACK_DETAIL_MAX_LENGTH,
  EXERCISE_FORMATS,
  EXERCISE_HELP_MAX_LENGTH,
  EXERCISE_ITEMS_MAX,
  EXERCISE_ITEMS_MIN,
  EXERCISE_MODES,
  EXERCISE_OPTION_MAX_LENGTH,
  EXERCISE_OPTIONS_MAX,
  EXERCISE_OPTIONS_MIN,
  EXERCISE_ORIGINS,
  EXERCISE_PROMPT_MAX_LENGTH,
  EXERCISE_RATINGS,
  EXERCISE_REASON_MAX_LENGTH,
  EXERCISE_REASONING_MAX,
  EXERCISE_REASONING_PROMPT_MAX_LENGTH,
  EXERCISE_REFERENCE_MAX_LENGTH,
  EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH,
  EXERCISE_SOURCE_MAX_LENGTH,
  EXERCISE_TITLE_MAX_LENGTH,
  LEARNING_DOCUMENT_OCCURRENCE_ID_MAX_LENGTH,
  LEARNING_DOCUMENT_VERSION,
  learningAnswer,
  type ExerciseActivity,
  type ExerciseAssistance,
  type ExerciseDraft,
  type ExerciseFeedback,
  type ExerciseFormat,
  type ExerciseItem,
  type ExerciseMode,
  type ExerciseMove,
  type ExerciseOrigin,
  type ExercisePin,
  type ExercisePreview,
  type ExerciseRating,
  type ExerciseStatus,
  type LearningBlock,
  type LearningDocument,
  type LearningOption,
} from '@ophinion/protocol/llm';
import { GatewayError } from './errors.js';

const CONCEPT_VERSION_MAX_LENGTH = 128;
const IDENTIFIER_MAX_LENGTH = 128;
const DEFAULT_REASONING_PROMPT = 'Why?';
const CHOICE_LABEL = 'Choose one';
const MULTI_CHOICE_LABEL = 'Choose all that apply';
const ORDERING_LABEL = 'Order the items';
const ANSWER_LABEL = 'Your answer';
const ORDERING_WIDGET = {
  owner: 'ai-tutor',
  name: 'Ordering',
  version: LEARNING_DOCUMENT_VERSION,
} as const;

const ASSISTANCE_RANK: Readonly<Record<ExerciseAssistance, number>> = {
  none: 0,
  hint: 1,
  scaffold: 2,
  revealed: 3,
};

const NOTICE_NO_HINT = 'No hint is available for this question.';
const NOTICE_NO_MORE_HINT =
  'No further hint is available. Continue with the scaffold or choose Independent.';
const NOTICE_ALREADY_REVEALED = 'The reference is already revealed.';
const NOTICE_SCAFFOLD_SAVED =
  'Scaffold response saved. Revise it if needed, or continue independently.';
const NOTICE_SCAFFOLD_CORRECT =
  'That scaffold step matches the expected answer. Revise it if needed, or continue independently.';
const NOTICE_SCAFFOLD_INCORRECT =
  'That scaffold step does not match the expected answer yet. Revise it and submit again, or continue independently.';
const MISCONCEPTION_PREFIX = 'misconception:';
const MAX_MISCONCEPTION_RULES = 8;
const MAX_MISCONCEPTION_CUES = 8;
const MAX_MISCONCEPTION_CUE_LENGTH = 120;
const MAX_MISCONCEPTION_HINT_LENGTH = 512;

interface MisconceptionRule {
  cues: string[];
  hint: string;
}

interface ParsedFeedbackReference {
  criteria: string;
  rules: MisconceptionRule[];
}

interface ParsedStructuredQuestion {
  reference: string;
  options: string[];
  key: number[];
}

interface ParsedQuestion {
  format: ExerciseFormat;
  reference: string;
  options?: string[];
  key?: number[];
}

function invalidRequest(message: string, domainCode?: string): GatewayError {
  return new GatewayError({
    code: 'invalid_request',
    message,
    ...(domainCode === undefined ? {} : { domainCode }),
  });
}

function conflict(message: string, domainCode?: string): GatewayError {
  return new GatewayError({
    code: 'conflict',
    message,
    ...(domainCode === undefined ? {} : { domainCode }),
  });
}

function notFound(message: string, domainCode?: string): GatewayError {
  return new GatewayError({
    code: 'not_found',
    message,
    ...(domainCode === undefined ? {} : { domainCode }),
  });
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function requiredText(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== 'string') throw invalidRequest(`Exercise ${label} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidRequest(`Exercise ${label} must not be blank.`);
  if (trimmed.length > maxLength) {
    throw invalidRequest(`Exercise ${label} exceeds ${maxLength} characters.`);
  }
  if (hasNul(trimmed)) throw invalidRequest(`Exercise ${label} contains an invalid character.`);
  return trimmed;
}

function requiredIdentifier(value: unknown, maxLength: number, label: string): string {
  if (typeof value !== 'string') throw invalidRequest(`Exercise ${label} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidRequest(`Exercise ${label} must not be blank.`);
  if (trimmed.length > maxLength) {
    throw invalidRequest(`Exercise ${label} exceeds ${maxLength} characters.`);
  }
  if (hasControlCharacter(trimmed)) {
    throw invalidRequest(`Exercise ${label} contains an invalid character.`);
  }
  return trimmed;
}

function optionalText(value: unknown, maxLength: number, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalidRequest(`Exercise ${label} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) {
    throw invalidRequest(`Exercise ${label} exceeds ${maxLength} characters.`);
  }
  if (hasNul(trimmed)) throw invalidRequest(`Exercise ${label} contains an invalid character.`);
  return trimmed;
}

function optionalHelpText(value: unknown): string | undefined {
  if (!nonBlank(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > EXERCISE_HELP_MAX_LENGTH || hasNul(trimmed)) return undefined;
  return trimmed;
}

function optionalReferenceText(value: unknown): string | undefined {
  if (!nonBlank(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > EXERCISE_REFERENCE_MAX_LENGTH || hasNul(trimmed)) return undefined;
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function includesValue<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function validateQuestionRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw invalidRequest('Exercise question revision must be a positive integer.');
  }
  return value as number;
}

function validateOptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw invalidRequest('Structured exercises require labeled options.');
  }
  if (raw.length < EXERCISE_OPTIONS_MIN || raw.length > EXERCISE_OPTIONS_MAX) {
    throw invalidRequest(
      `Exercise options must contain between ${EXERCISE_OPTIONS_MIN} and ${EXERCISE_OPTIONS_MAX} labels.`,
    );
  }
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const label = requiredText(entry, EXERCISE_OPTION_MAX_LENGTH, `option ${index + 1}`);
    if (seen.has(label)) {
      throw invalidRequest('Exercise options must have distinct labels.');
    }
    seen.add(label);
    return label;
  });
}

function validateKey(format: ExerciseFormat, raw: unknown, optionCount: number): number[] {
  if (!Array.isArray(raw)) {
    throw invalidRequest('Structured exercises require a private key.');
  }
  if (format === 'choice' && raw.length !== 1) {
    throw invalidRequest('Single choice exercises require exactly one key index.');
  }
  if (format === 'multiChoice' && (raw.length < 1 || raw.length > optionCount)) {
    throw invalidRequest(
      'Multiple selection exercises require between one and all option indices.',
    );
  }
  if (format === 'ordering' && raw.length !== optionCount) {
    throw invalidRequest('Ordering exercises require one key index per option.');
  }
  const seen = new Set<number>();
  return raw.map((entry) => {
    if (!Number.isSafeInteger(entry) || (entry as number) < 1 || (entry as number) > optionCount) {
      throw invalidRequest('Exercise key indices must refer to existing options.');
    }
    const index = entry as number;
    if (seen.has(index)) {
      throw invalidRequest('Exercise key indices must be distinct.');
    }
    seen.add(index);
    return index;
  });
}

function validateReasoning(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw invalidRequest('Exercise reasoning prompts must be a list.');
  }
  if (raw.length < 1 || raw.length > EXERCISE_REASONING_MAX) {
    throw invalidRequest(
      `Exercise reasoning must contain between 1 and ${EXERCISE_REASONING_MAX} prompts.`,
    );
  }
  return raw.map((entry, index) =>
    requiredText(entry, EXERCISE_REASONING_PROMPT_MAX_LENGTH, `reasoning prompt ${index + 1}`),
  );
}

function normalizedReasoning(mode: ExerciseMode, format: ExerciseFormat, raw: unknown): string[] {
  if (raw !== undefined) {
    if (!Array.isArray(raw)) {
      throw invalidRequest('Exercise reasoning prompts must be a list.');
    }
    if (raw.length > 0) return validateReasoning(raw);
  }
  if (mode === 'code_reading' || (mode === 'recall' && format !== 'answer')) {
    return [DEFAULT_REASONING_PROMPT];
  }
  return [];
}

function stableId(
  prefix: string,
  occurrenceId: string,
  pin: ExercisePin,
  ...parts: Array<string | number>
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([occurrenceId, pin.questionId, pin.questionRevision, ...parts]), 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `${prefix}${digest}`;
}

function buildDocument(
  pin: ExercisePin,
  occurrenceId: string,
  format: ExerciseFormat,
  prompt: string,
  options: string[] | undefined,
): LearningDocument {
  const blocks: LearningBlock[] = [
    {
      id: stableId('b', occurrenceId, pin, 'prompt'),
      kind: 'markdown',
      text: prompt,
    },
  ];
  if (format === 'answer') {
    blocks.push({
      id: stableId('b', occurrenceId, pin, 'response'),
      kind: 'answer',
      label: ANSWER_LABEL,
    });
  } else {
    const optionList = options ?? [];
    const learningOptions: LearningOption[] = optionList.map((label, index) => ({
      id: stableId('o', occurrenceId, pin, 'option', index),
      label,
    }));
    if (format === 'choice') {
      blocks.push({
        id: stableId('b', occurrenceId, pin, 'response'),
        kind: 'choice',
        label: CHOICE_LABEL,
        options: learningOptions,
      });
    } else if (format === 'multiChoice') {
      blocks.push({
        id: stableId('b', occurrenceId, pin, 'response'),
        kind: 'multiChoice',
        label: MULTI_CHOICE_LABEL,
        options: learningOptions,
      });
    } else {
      blocks.push({
        id: stableId('b', occurrenceId, pin, 'response'),
        kind: 'ordering',
        label: ORDERING_LABEL,
        options: learningOptions,
        widget: ORDERING_WIDGET,
      });
    }
  }
  blocks.push({
    id: stableId('b', occurrenceId, pin, 'submit'),
    kind: 'submit',
  });
  return {
    version: LEARNING_DOCUMENT_VERSION,
    occurrenceId,
    blocks,
  };
}

/**
 * Builds one pinned exercise item and its normalized learning document. The document carries the
 * prompt and opaque stable response identities only; keys, references and help stay off it.
 */
export function createExerciseItem(
  question: ExercisePreview,
  conceptVersion: string,
  title: string,
  occurrenceId: string,
): ExerciseItem {
  if (!isRecord(question)) throw invalidRequest('Exercise preview is required.');
  if (!isRecord(question.draft)) throw invalidRequest('Exercise draft is required.');
  const draft = question.draft as ExerciseDraft;
  const pin: ExercisePin = {
    questionId: requiredIdentifier(question.questionId, IDENTIFIER_MAX_LENGTH, 'question id'),
    questionRevision: validateQuestionRevision(question.questionRevision),
  };
  if (!includesValue(EXERCISE_MODES, draft.mode)) {
    throw invalidRequest('Exercise mode is invalid.');
  }
  if (!includesValue(EXERCISE_FORMATS, draft.format)) {
    throw invalidRequest('Exercise format is invalid.');
  }
  if (!includesValue(EXERCISE_ORIGINS, question.origin)) {
    throw invalidRequest('Exercise origin is invalid.');
  }
  const mode = draft.mode;
  const format = draft.format;
  const origin = question.origin as ExerciseOrigin;
  const conceptId = requiredIdentifier(draft.conceptId, IDENTIFIER_MAX_LENGTH, 'concept id');
  const version = requiredIdentifier(conceptVersion, CONCEPT_VERSION_MAX_LENGTH, 'concept version');
  const itemTitle = requiredText(title, EXERCISE_TITLE_MAX_LENGTH, 'title');
  const occurrence = requiredIdentifier(
    occurrenceId,
    LEARNING_DOCUMENT_OCCURRENCE_ID_MAX_LENGTH,
    'occurrence id',
  );
  const prompt = requiredText(draft.prompt, EXERCISE_PROMPT_MAX_LENGTH, 'prompt');
  requiredText(draft.reference, EXERCISE_REFERENCE_MAX_LENGTH, 'reference');
  const reasoning = normalizedReasoning(mode, format, draft.reasoning);

  let options: string[] | undefined;
  if (format !== 'answer') {
    options = validateOptions(draft.options);
    validateKey(format, draft.key, options.length);
  }

  const source = optionalText(
    draft.source ?? question.source,
    EXERCISE_SOURCE_MAX_LENGTH,
    'source',
  );
  if (origin === 'sourced' && source === undefined) {
    throw invalidRequest('Sourced exercises require a source locator.');
  }

  const document = buildDocument(pin, occurrence, format, prompt, options);
  return {
    ...pin,
    conceptId,
    conceptVersion: version,
    title: itemTitle,
    mode,
    format,
    origin,
    ...(source === undefined ? {} : { source }),
    repeat: question.exposed === true,
    document,
    reasoning,
    reasons: [],
    assistance: 'none',
  };
}

function cloneItem(item: ExerciseItem): ExerciseItem {
  return {
    ...item,
    reasoning: [...item.reasoning],
    reasons: [...item.reasons],
    ...(item.selection === undefined ? {} : { selection: [...item.selection] }),
    ...(item.feedback === undefined ? {} : { feedback: { ...item.feedback } }),
  };
}

function cloneActivity(activity: ExerciseActivity): ExerciseActivity {
  return {
    ...activity,
    items: activity.items.map(cloneItem),
  };
}

function freshTestItem(item: ExerciseItem): ExerciseItem {
  return {
    questionId: item.questionId,
    questionRevision: item.questionRevision,
    conceptId: item.conceptId,
    conceptVersion: item.conceptVersion,
    title: item.title,
    mode: item.mode,
    format: item.format,
    origin: item.origin,
    ...(item.source === undefined ? {} : { source: item.source }),
    repeat: item.repeat,
    document: item.document,
    reasoning: [...item.reasoning],
    reasons: [],
    assistance: 'none',
  };
}

function assertActivityShape(activity: ExerciseActivity): void {
  if (!isRecord(activity)) throw invalidRequest('Exercise activity is required.');
  if (activity.kind !== 'practice' && activity.kind !== 'test') {
    throw invalidRequest('Exercise activity kind is invalid.');
  }
  if (!Array.isArray(activity.items)) throw invalidRequest('Exercise activity items are invalid.');
  if (activity.items.length < EXERCISE_ITEMS_MIN || activity.items.length > EXERCISE_ITEMS_MAX) {
    throw invalidRequest(
      `Exercise activity must contain between ${EXERCISE_ITEMS_MIN} and ${EXERCISE_ITEMS_MAX} items.`,
    );
  }
  if (
    !Number.isSafeInteger(activity.index) ||
    activity.index < 0 ||
    activity.index >= activity.items.length
  ) {
    throw invalidRequest('Exercise activity index is out of range.');
  }
  const item = activity.items[activity.index];
  if (item === undefined) throw invalidRequest('Exercise activity item is missing.');
  if (
    !Number.isSafeInteger(activity.part) ||
    activity.part < 0 ||
    activity.part > item.reasoning.length
  ) {
    throw invalidRequest('Exercise activity reasoning position is out of range.');
  }
}

function currentItem(activity: ExerciseActivity): ExerciseItem {
  const item = activity.items[activity.index];
  if (item === undefined) throw invalidRequest('Exercise activity index is out of range.');
  return item;
}

function matchingQuestion(
  item: ExerciseItem,
  questions: readonly (ExercisePreview | undefined)[] | undefined,
): ExercisePreview | undefined {
  if (!Array.isArray(questions)) return undefined;
  for (const question of questions) {
    if (question === undefined) continue;
    if (
      question.questionId === item.questionId &&
      question.questionRevision === item.questionRevision
    ) {
      return question;
    }
  }
  return undefined;
}

function parseDraftForItem(
  item: ExerciseItem,
  question: ExercisePreview | undefined,
): ParsedQuestion | undefined {
  if (question === undefined || !isRecord(question.draft)) return undefined;
  if (
    question.questionId !== item.questionId ||
    question.questionRevision !== item.questionRevision
  ) {
    return undefined;
  }
  const draft = question.draft as ExerciseDraft;
  if (draft.format !== item.format) return undefined;
  if (!includesValue(EXERCISE_FORMATS, draft.format)) return undefined;
  let reference: string;
  try {
    reference = requiredText(draft.reference, EXERCISE_REFERENCE_MAX_LENGTH, 'reference');
  } catch {
    return undefined;
  }
  if (draft.format === 'answer') return { format: draft.format, reference };
  let options: string[];
  let key: number[];
  try {
    options = validateOptions(draft.options);
    key = validateKey(draft.format, draft.key, options.length);
  } catch {
    return undefined;
  }
  return { format: draft.format, reference, options, key };
}

function parsedStructured(parsed: ParsedQuestion): ParsedStructuredQuestion | undefined {
  if (parsed.options === undefined || parsed.key === undefined) return undefined;
  return { reference: parsed.reference, options: parsed.options, key: parsed.key };
}

function responseBlock(document: LearningDocument): LearningBlock | undefined {
  return document.blocks.find(
    (block) => block.kind === 'choice' || block.kind === 'multiChoice' || block.kind === 'ordering',
  );
}

function expectedBlockKind(
  format: ExerciseFormat,
): 'choice' | 'multiChoice' | 'ordering' | undefined {
  if (format === 'choice') return 'choice';
  if (format === 'multiChoice') return 'multiChoice';
  if (format === 'ordering') return 'ordering';
  return undefined;
}

function selectionIndices(item: ExerciseItem, selection: readonly string[]): number[] | undefined {
  const block = responseBlock(item.document);
  if (block === undefined) return undefined;
  const expected = expectedBlockKind(item.format);
  if (expected === undefined || block.kind !== expected) return undefined;
  if (!('options' in block)) return undefined;
  const options = block.options;
  if (item.format === 'choice' && selection.length !== 1) return undefined;
  if (
    item.format === 'multiChoice' &&
    (selection.length < 1 || selection.length > options.length)
  ) {
    return undefined;
  }
  if (item.format === 'ordering' && selection.length !== options.length) return undefined;
  const seen = new Set<number>();
  const indices: number[] = [];
  for (const id of selection) {
    const index = options.findIndex((option) => option.id === id);
    if (index < 0 || seen.has(index)) return undefined;
    seen.add(index);
    indices.push(index);
  }
  return indices;
}

function sortedNumbers(values: readonly number[]): number[] {
  return [...values].sort((left, right) => left - right);
}

function keyMatches(
  item: ExerciseItem,
  selection: readonly string[],
  key: readonly number[],
): boolean | undefined {
  const selected = selectionIndices(item, selection);
  if (selected === undefined) return undefined;
  const expected = key.map((index) => index - 1);
  if (expected.some((index) => index < 0 || index >= (parsedOptionCount(item) ?? 0))) {
    return undefined;
  }
  if (item.format === 'multiChoice') {
    const left = sortedNumbers(selected);
    const right = sortedNumbers(expected);
    return left.length === right.length && left.every((value, index) => value === right[index]);
  }
  return (
    selected.length === expected.length &&
    selected.every((value, index) => value === expected[index])
  );
}

function parsedOptionCount(item: ExerciseItem): number | undefined {
  const block = responseBlock(item.document);
  if (block === undefined || !('options' in block)) return undefined;
  return block.options.length;
}

function unavailableFeedback(detail: string): ExerciseFeedback {
  return { verdict: 'unavailable', detail: boundedDetail(detail) };
}

function boundedDetail(detail: string): string {
  return detail.length <= EXERCISE_FEEDBACK_DETAIL_MAX_LENGTH
    ? detail
    : `${detail.slice(0, EXERCISE_FEEDBACK_DETAIL_MAX_LENGTH - 1)}…`;
}

function normalizeCueText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKC')
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function parseMisconceptionRule(body: string): MisconceptionRule | undefined {
  const arrow = body.indexOf('=>');
  if (arrow < 0) return undefined;
  const cuesPart = body.slice(0, arrow).trim();
  const hint = body.slice(arrow + 2).trim();
  if (
    cuesPart.length === 0 ||
    hint.length === 0 ||
    hint.length > MAX_MISCONCEPTION_HINT_LENGTH ||
    hasNul(hint)
  ) {
    return undefined;
  }
  const cues = cuesPart
    .split('|')
    .map((cue) => cue.trim())
    .filter((cue) => cue.length > 0);
  if (
    cues.length === 0 ||
    cues.length > MAX_MISCONCEPTION_CUES ||
    cues.some((cue) => cue.length > MAX_MISCONCEPTION_CUE_LENGTH || hasNul(cue))
  ) {
    return undefined;
  }
  return { cues, hint };
}

/**
 * Authored criteria may include optional misconception rules, one per line:
 * `Misconception: cue one | cue two => Targeted hint text`.
 * Rule lines are hidden from the criteria projection and matched as normalized whole phrases
 * against submitted reasoning; invalid rule lines stay ordinary criteria text.
 */
function markdownFenceMarker(line: string): { character: string; length: number } | undefined {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('```') && !trimmed.startsWith('~~~')) return undefined;
  const character = trimmed.charAt(0);
  let length = 0;
  while (trimmed.charAt(length) === character) length += 1;
  return { character, length };
}

function closingFence(
  line: string,
  marker: { character: string; length: number } | undefined,
  fence: { character: string; length: number },
): boolean {
  if (marker === undefined) return false;
  if (marker.character !== fence.character || marker.length < fence.length) return false;
  return line.trim().slice(marker.length).trim().length === 0;
}

function parseRuleLine(line: string): MisconceptionRule | undefined {
  const trimmed = line.trim();
  if (!trimmed.toLowerCase().startsWith(MISCONCEPTION_PREFIX)) return undefined;
  return parseMisconceptionRule(trimmed.slice(MISCONCEPTION_PREFIX.length));
}

function parseFeedbackReference(reference: string): ParsedFeedbackReference {
  const normalized = reference.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const criteriaLines: string[] = [];
  const rules: MisconceptionRule[] = [];
  let fence: { character: string; length: number } | undefined;
  for (const line of normalized.split('\n')) {
    const marker = markdownFenceMarker(line);
    if (fence !== undefined) {
      criteriaLines.push(line);
      if (closingFence(line, marker, fence)) fence = undefined;
      continue;
    }
    if (marker !== undefined) {
      fence = marker;
      criteriaLines.push(line);
      continue;
    }
    const rule = parseRuleLine(line);
    if (rule === undefined) {
      criteriaLines.push(line);
      continue;
    }
    if (rules.length < MAX_MISCONCEPTION_RULES) rules.push(rule);
  }
  const criteria = criteriaLines.join('\n').trim();
  return { criteria: criteria.length > 0 ? criteria : normalized.trim(), rules };
}

function reasoningText(item: ExerciseItem): string {
  const parts = item.reasons.filter((reason) => nonBlank(reason));
  if (parts.length > 0) return parts.join(' ');
  if (item.format === 'answer' && nonBlank(item.answer)) return item.answer;
  if (item.format !== 'answer' && item.selection === undefined && nonBlank(item.answer)) {
    return item.answer;
  }
  return '';
}

function matchingMisconception(
  rules: readonly MisconceptionRule[],
  item: ExerciseItem,
): MisconceptionRule | undefined {
  if (rules.length === 0) return undefined;
  const text = reasoningText(item);
  if (text.trim().length === 0) return undefined;
  const normalizedText = ` ${normalizeCueText(text)} `;
  for (const rule of rules) {
    for (const cue of rule.cues) {
      const normalizedCue = normalizeCueText(cue);
      if (normalizedCue.length > 0 && normalizedText.includes(` ${normalizedCue} `)) {
        return rule;
      }
    }
  }
  return undefined;
}

function invalidatedStatusDetail(status: 'stale' | 'retired'): string {
  return `This question is ${status} and cannot be checked automatically right now. Your work is preserved, but this item cannot be rated.`;
}

function pendingResponseDetail(
  hasReasoning: boolean,
  misconception: MisconceptionRule | undefined,
): string {
  if (misconception !== undefined) {
    return `This response has a reference rubric rather than a fixed key, so no automatic verdict is available. Your explanation matches a misconception: ${misconception.hint} Compare your answer with the reference criteria, then confirm a rating.`;
  }
  return hasReasoning
    ? 'This response has a reference rubric rather than a fixed key, so no automatic verdict is available. Compare your answer and reasoning with the reference criteria, then confirm a rating.'
    : 'This response has a reference rubric rather than a fixed key, so no automatic verdict is available. Compare your answer with the reference criteria, then confirm a rating.';
}

function pendingManualDetail(misconception: MisconceptionRule | undefined): string {
  if (misconception !== undefined) {
    return `This response was entered without a structured selection, so no automatic key comparison is available. Your explanation matches a misconception: ${misconception.hint} Compare your answer with the reference criteria, then confirm a rating.`;
  }
  return 'This response was entered without a structured selection, so no automatic key comparison is available. Compare your answer with the reference criteria, then confirm a rating.';
}

function correctDetail(
  hasReasoning: boolean,
  misconception: MisconceptionRule | undefined,
): string {
  if (misconception !== undefined) {
    return `Your answer matches the expected key, but your reasoning matches a misconception: ${misconception.hint} The key match confirms only the conclusion, not the reasoning; compare your explanation with the reference criteria, which may describe a different valid route.`;
  }
  if (!hasReasoning) {
    return 'Your answer matches the expected key. Review the reference to confirm the deciding step.';
  }
  return 'Your answer matches the expected key. That confirms only the conclusion, not the reasoning; compare your explanation with the reference criteria, which may describe a different valid route.';
}

function incorrectDetail(
  hasReasoning: boolean,
  misconception: MisconceptionRule | undefined,
): string {
  if (misconception !== undefined) {
    return `Your answer does not match the expected key, and your reasoning matches a misconception: ${misconception.hint} Compare your answer and each reasoning step with the reference criteria before choosing a rating.`;
  }
  if (!hasReasoning) {
    return 'Your answer does not match the expected key. Review the reference for the deciding step.';
  }
  return 'Your answer does not match the expected key. Compare your answer and each reasoning step with the reference criteria before choosing a rating.';
}

function computeFeedback(
  item: ExerciseItem,
  question: ExercisePreview | undefined,
): ExerciseFeedback {
  const parsed = parseDraftForItem(item, question);
  if (parsed === undefined || question === undefined) {
    return unavailableFeedback(
      'Automatic checking is unavailable for this item. Your work is preserved; choose a rating if appropriate.',
    );
  }
  const status: ExerciseStatus = question.status;
  if (status === 'stale' || status === 'retired') {
    return unavailableFeedback(invalidatedStatusDetail(status));
  }
  if (status === 'disputed') {
    return unavailableFeedback(
      'This question is disputed and cannot be checked automatically right now. Your work is preserved; choose a rating if appropriate.',
    );
  }
  const feedbackReference = parseFeedbackReference(parsed.reference);
  const misconception = matchingMisconception(feedbackReference.rules, item);
  const hasReasoning = item.reasoning.length > 0;
  if (parsed.format === 'answer') {
    return {
      verdict: 'pending',
      reference: feedbackReference.criteria,
      detail: boundedDetail(pendingResponseDetail(hasReasoning, misconception)),
    };
  }
  const structured = parsedStructured(parsed);
  if (structured === undefined) {
    return unavailableFeedback(
      'This question cannot be checked automatically right now. Your work is preserved; choose a rating if appropriate.',
    );
  }
  if (item.selection === undefined || item.selection.length === 0) {
    return {
      verdict: 'pending',
      reference: feedbackReference.criteria,
      detail: boundedDetail(pendingManualDetail(misconception)),
    };
  }
  const match = keyMatches(item, item.selection, structured.key);
  if (match === undefined) {
    return unavailableFeedback(
      'This response does not match the question response options, so no fixed verdict is available. Your work is preserved; choose a rating if appropriate.',
    );
  }
  const detail = match
    ? correctDetail(hasReasoning, misconception)
    : incorrectDetail(hasReasoning, misconception);
  return {
    verdict: match ? 'correct' : 'incorrect',
    reference: feedbackReference.criteria,
    detail: boundedDetail(detail),
  };
}

function hasResponse(item: ExerciseItem): boolean {
  return nonBlank(item.answer) || (item.selection !== undefined && item.selection.length > 0);
}

function firstMissingReason(item: ExerciseItem): number {
  for (let index = 0; index < item.reasoning.length; index += 1) {
    if (!nonBlank(item.reasons[index])) return index;
  }
  return -1;
}

function hasCompleteReasons(item: ExerciseItem): boolean {
  return firstMissingReason(item) < 0;
}

function testItemComplete(item: ExerciseItem): boolean {
  return hasResponse(item) && hasCompleteReasons(item);
}

function escalateAssistance(
  current: ExerciseAssistance,
  next: ExerciseAssistance,
): ExerciseAssistance {
  return ASSISTANCE_RANK[next] > ASSISTANCE_RANK[current] ? next : current;
}

function clearFeedbackState(item: ExerciseItem): void {
  delete item.feedback;
  delete item.rating;
  delete item.dismissed;
}

function sameStringList(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function validSelectionIds(selection: unknown): selection is string[] {
  if (!Array.isArray(selection)) return false;
  if (selection.length < 1 || selection.length > EXERCISE_OPTIONS_MAX) return false;
  return selection.every(
    (id) =>
      typeof id === 'string' &&
      id.trim().length > 0 &&
      id.length <= IDENTIFIER_MAX_LENGTH &&
      !hasControlCharacter(id),
  );
}

function resolveSelectionResponse(
  item: ExerciseItem,
  move: Extract<ExerciseMove, { kind: 'respond' }>,
): { selection: string[]; answer: string } {
  if (item.format === 'answer') {
    throw invalidRequest('This question expects a text answer, not a selection.');
  }
  if (!validSelectionIds(move.selection)) {
    throw invalidRequest('Selection contains an invalid option identifier.');
  }
  const derived = learningAnswer(item.document, move.selection);
  if (derived === undefined) {
    throw invalidRequest('The selection is not valid for this question.');
  }
  const block = responseBlock(item.document);
  if (block === undefined || block.kind !== expectedBlockKind(item.format)) {
    throw invalidRequest('The selection does not match this question format.');
  }
  if (derived.length > EXERCISE_DERIVED_ANSWER_MAX_LENGTH) {
    throw invalidRequest('The derived answer is too long.');
  }
  if (nonBlank(move.answer) && move.answer.trim() !== derived) {
    throw invalidRequest('A structured response answer must be empty or match its selection.');
  }
  return { selection: [...move.selection], answer: derived };
}

function resolveResponse(
  item: ExerciseItem,
  move: Extract<ExerciseMove, { kind: 'respond' }>,
): { selection?: string[]; answer: string } {
  if (move.selection !== undefined) return resolveSelectionResponse(item, move);
  const answer = requiredText(move.answer, EXERCISE_ANSWER_MAX_LENGTH, 'answer');
  return { answer };
}

function respondScaffold(
  next: ExerciseActivity,
  item: ExerciseItem,
  move: Extract<ExerciseMove, { kind: 'respond' }>,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  let scaffoldAnswer: string;
  let compared: boolean | undefined;
  if (move.selection !== undefined) {
    if (item.format === 'answer') {
      throw invalidRequest('This question expects a text answer, not a selection.');
    }
    const response = resolveResponse(item, move);
    scaffoldAnswer = response.answer;
    const question = matchingQuestion(item, questions);
    const parsed = parseDraftForItem(item, question);
    const structured = parsed === undefined ? undefined : parsedStructured(parsed);
    if (
      question !== undefined &&
      question.status !== 'disputed' &&
      question.status !== 'stale' &&
      question.status !== 'retired' &&
      structured !== undefined &&
      response.selection !== undefined
    ) {
      compared = keyMatches(item, response.selection, structured.key);
    }
  } else {
    scaffoldAnswer = requiredText(
      move.answer,
      EXERCISE_SCAFFOLD_ANSWER_MAX_LENGTH,
      'scaffold answer',
    );
  }
  next.scaffoldAnswer = scaffoldAnswer;
  item.assistance = escalateAssistance(item.assistance, 'scaffold');
  next.notice = scaffoldNotice(compared);
  return next;
}

function scaffoldNotice(compared: boolean | undefined): string {
  if (compared === true) return NOTICE_SCAFFOLD_CORRECT;
  if (compared === false) return NOTICE_SCAFFOLD_INCORRECT;
  return NOTICE_SCAFFOLD_SAVED;
}

function respondAnswerStage(
  next: ExerciseActivity,
  item: ExerciseItem,
  move: Extract<ExerciseMove, { kind: 'respond' }>,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  const previousAnswer = item.answer;
  const previousSelection = item.selection === undefined ? undefined : [...item.selection];
  const hadResponse = hasResponse(item);
  const response = resolveResponse(item, move);
  const changed =
    hadResponse &&
    (previousAnswer !== response.answer || !sameStringList(previousSelection, response.selection));

  item.answer = response.answer;
  if (response.selection === undefined) delete item.selection;
  else item.selection = response.selection;
  clearFeedbackState(item);
  delete next.notice;
  if (changed) item.reasons = [];

  if (item.reasoning.length > 0 && !hasCompleteReasons(item)) {
    next.stage = 'reasoning';
    next.part = firstMissingReason(item);
    return next;
  }
  next.part = 0;
  delete next.help;
  delete next.notice;
  if (next.kind === 'practice') {
    item.feedback = computeFeedback(item, matchingQuestion(item, questions));
    next.stage = 'feedback';
  } else {
    next.stage = 'answer';
  }
  return next;
}

function respondReasoningStage(
  next: ExerciseActivity,
  item: ExerciseItem,
  move: Extract<ExerciseMove, { kind: 'respond' }>,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (move.selection !== undefined) {
    throw invalidRequest('Reasoning responses must be plain text.');
  }
  const text = requiredText(move.answer, EXERCISE_REASON_MAX_LENGTH, 'reasoning response');
  if (item.reasoning.length === 0) {
    throw conflict('This question has no reasoning prompts.');
  }
  const part = next.part;
  if (!Number.isSafeInteger(part) || part < 0 || part >= item.reasoning.length) {
    throw invalidRequest('Reasoning position is out of range.');
  }
  if (part > item.reasons.length) {
    throw conflict('Earlier reasoning prompts are not submitted.');
  }
  const changed = item.reasons[part] !== undefined && item.reasons[part] !== text;
  const reasons = [...item.reasons];
  reasons[part] = text;
  if (changed) reasons.length = part + 1;
  item.reasons = reasons;
  clearFeedbackState(item);
  delete next.notice;
  const missing = firstMissingReason(item);
  if (missing >= 0) {
    next.stage = 'reasoning';
    next.part = missing;
    return next;
  }
  next.part = 0;
  delete next.help;
  delete next.notice;
  if (next.kind === 'practice') {
    item.feedback = computeFeedback(item, matchingQuestion(item, questions));
    next.stage = 'feedback';
  } else {
    next.stage = 'answer';
  }
  return next;
}

function respond(
  next: ExerciseActivity,
  item: ExerciseItem,
  move: Extract<ExerciseMove, { kind: 'respond' }>,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (next.stage === 'worked') {
    throw conflict('The worked example has no response field.');
  }
  if (next.stage === 'scaffold') {
    if (next.kind !== 'practice') {
      throw conflict('Scaffold responses are only available during practice.');
    }
    return respondScaffold(next, item, move, questions);
  }
  if (next.stage === 'answer') {
    return respondAnswerStage(next, item, move, questions);
  }
  if (next.stage === 'reasoning') {
    return respondReasoningStage(next, item, move, questions);
  }
  if (next.stage === 'feedback' || next.stage === 'summary' || next.stage === 'review') {
    throw conflict(
      next.kind === 'test'
        ? 'This test is frozen after submission.'
        : 'Retry or revise before submitting another answer.',
    );
  }
  throw conflict('This exercise is not accepting responses.');
}

function reviseReasoning(
  next: ExerciseActivity,
  move: Extract<ExerciseMove, { kind: 'revise' }>,
): ExerciseActivity {
  const item = currentItem(next);
  if (next.kind === 'practice') {
    if (next.stage !== 'reasoning' && next.stage !== 'feedback') {
      throw conflict('Reasoning can be revised only while answering or after practice feedback.');
    }
  } else if (next.stage !== 'answer' && next.stage !== 'reasoning') {
    throw conflict('Responses are frozen after test submission.');
  }
  if (item.reasoning.length === 0) {
    throw conflict('This question has no reasoning prompts.');
  }
  const part = move.part;
  if (!Number.isSafeInteger(part) || part < 0 || part >= item.reasoning.length) {
    throw invalidRequest('Reasoning position is out of range.');
  }
  if (!hasResponse(item)) {
    throw conflict('Submit an answer before revising reasoning.');
  }
  if (part > item.reasons.length) {
    throw conflict('Reasoning part has not been reached yet.');
  }
  const hadReference = item.feedback?.reference !== undefined;
  clearFeedbackState(item);
  if (hadReference) item.assistance = escalateAssistance(item.assistance, 'revealed');
  next.stage = 'reasoning';
  next.part = part;
  delete next.notice;
  return next;
}

function navigateTest(
  next: ExerciseActivity,
  move: Extract<ExerciseMove, { kind: 'navigate' }>,
): ExerciseActivity {
  if (next.kind !== 'test') {
    throw conflict('Navigation is available only during a test.');
  }
  if (next.stage !== 'answer' && next.stage !== 'reasoning') {
    throw conflict('The test is frozen after submission.');
  }
  if (!Number.isSafeInteger(move.index) || move.index < 0 || move.index >= next.items.length) {
    throw invalidRequest('Question index is out of range.');
  }
  next.index = move.index;
  const target = currentItem(next);
  delete next.help;
  delete next.scaffoldAnswer;
  delete next.notice;
  if (hasResponse(target) && target.reasoning.length > 0 && !hasCompleteReasons(target)) {
    next.stage = 'reasoning';
    next.part = firstMissingReason(target);
  } else {
    next.stage = 'answer';
    next.part = 0;
  }
  return next;
}

function testGapCounts(activity: ExerciseActivity): { unanswered: number; incomplete: number } {
  let unanswered = 0;
  let incomplete = 0;
  for (const item of activity.items) {
    if (!hasResponse(item)) unanswered += 1;
    else if (!hasCompleteReasons(item)) incomplete += 1;
  }
  return { unanswered, incomplete };
}

function testGapMessage(unanswered: number, incomplete: number): string {
  const parts: string[] = [];
  if (unanswered > 0) {
    parts.push(`${unanswered} unanswered question${unanswered === 1 ? '' : 's'}`);
  }
  if (incomplete > 0) {
    parts.push(`${incomplete} response${incomplete === 1 ? '' : 's'} missing required reasoning`);
  }
  return `Test has ${parts.join(' and ')}. Submit again to accept the gaps.`;
}

function finalizeTestFeedback(
  next: ExerciseActivity,
  questions: readonly (ExercisePreview | undefined)[],
): void {
  for (const item of next.items) {
    delete item.rating;
    delete item.dismissed;
    if (testItemComplete(item)) {
      item.feedback = computeFeedback(item, matchingQuestion(item, questions));
    } else {
      delete item.feedback;
    }
  }
}

function finishTest(
  next: ExerciseActivity,
  move: Extract<ExerciseMove, { kind: 'finishTest' }>,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (next.kind !== 'test') {
    throw conflict('Only a test can be submitted.');
  }
  if (next.stage !== 'answer' && next.stage !== 'reasoning') {
    throw conflict('This test was already submitted or is not active.');
  }
  const { unanswered, incomplete } = testGapCounts(next);
  if (unanswered + incomplete > 0 && move.acceptGaps !== true) {
    throw invalidRequest(testGapMessage(unanswered, incomplete), 'test_gaps');
  }
  finalizeTestFeedback(next, questions);
  next.stage = 'summary';
  next.index = 0;
  next.part = 0;
  delete next.help;
  delete next.scaffoldAnswer;
  delete next.notice;
  return next;
}

function reviewFromSummary(next: ExerciseActivity): ExerciseActivity {
  if (next.kind !== 'test' || next.stage !== 'summary') {
    throw conflict('Review starts after a submitted test summary.');
  }
  delete next.help;
  delete next.scaffoldAnswer;
  delete next.notice;
  next.part = 0;
  const index = next.items.findIndex((item) => item.feedback !== undefined);
  if (index < 0) {
    next.stage = 'finished';
    next.index = 0;
    return next;
  }
  next.stage = 'review';
  next.index = index;
  return next;
}

function assertQuestionRateable(
  item: ExerciseItem,
  questions: readonly (ExercisePreview | undefined)[],
): void {
  const question = matchingQuestion(item, questions);
  if (question?.status === 'stale' || question?.status === 'retired') {
    throw conflict('An invalidated question cannot be rated.', 'question_invalidated');
  }
}

function assertRatingStage(next: ExerciseActivity, item: ExerciseItem): void {
  if (next.kind === 'practice') {
    if (next.stage !== 'feedback') {
      throw conflict('Practice items can be rated only when feedback is shown.');
    }
    if (item.feedback === undefined) {
      throw conflict('Practice feedback has not been released.');
    }
    return;
  }
  if (next.stage !== 'review') {
    throw conflict('Test items can be rated only during review.');
  }
  if (item.feedback === undefined) {
    throw conflict('This item has no submitted response to review.');
  }
}

function applyRating(
  next: ExerciseActivity,
  outcome: ExerciseRating,
  questions?: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (!includesValue(EXERCISE_RATINGS, outcome)) {
    throw invalidRequest('Exercise rating is invalid.');
  }
  const item = currentItem(next);
  assertRatingStage(next, item);
  if (item.dismissed === true) {
    throw conflict('A dismissed item cannot be rated.');
  }
  // Validity comes from the structured preview supplied by the live bank, never from feedback text.
  if (questions !== undefined) assertQuestionRateable(item, questions);
  if (item.rating !== undefined && item.rating !== outcome) {
    throw conflict('This item already has a different rating.');
  }
  item.rating = outcome;
  return next;
}

function advancePracticeReview(next: ExerciseActivity, item: ExerciseItem): ExerciseActivity {
  if (next.stage !== 'feedback') {
    throw conflict('Only a practice item with feedback can be advanced.');
  }
  if (item.dismissed === true && item.rating === undefined) {
    next.stage = 'cancelled';
    clearCancelledCredit(next);
    return next;
  }
  if (item.rating === undefined) {
    throw conflict('Rate or dismiss the practice item before continuing.');
  }
  const nextIndex = next.index + 1;
  if (nextIndex < next.items.length) {
    next.index = nextIndex;
    next.stage = 'answer';
    return next;
  }
  next.stage = 'finished';
  return next;
}

function advanceTestReview(next: ExerciseActivity, item: ExerciseItem): ExerciseActivity {
  if (next.kind !== 'test' || next.stage !== 'review') {
    throw conflict('Only test review can be advanced.');
  }
  if (item.rating === undefined && item.dismissed !== true) {
    throw conflict('Confirm a rating or dismiss the current review item before continuing.');
  }
  for (let index = next.index + 1; index < next.items.length; index += 1) {
    const candidate = next.items[index];
    if (candidate !== undefined && candidate.feedback !== undefined) {
      next.index = index;
      next.stage = 'review';
      return next;
    }
  }
  next.stage = 'finished';
  return next;
}

function advanceReviewState(next: ExerciseActivity): ExerciseActivity {
  const item = currentItem(next);
  delete next.help;
  delete next.scaffoldAnswer;
  delete next.notice;
  next.part = 0;
  return next.kind === 'practice'
    ? advancePracticeReview(next, item)
    : advanceTestReview(next, item);
}

function dismiss(next: ExerciseActivity): ExerciseActivity {
  const item = currentItem(next);
  if (next.kind === 'practice') {
    if (next.stage !== 'feedback') {
      throw conflict('Dismiss is available only with released practice feedback.');
    }
    if (item.rating !== undefined) {
      throw conflict('This item already has a confirmed rating.');
    }
    item.dismissed = true;
    next.stage = 'cancelled';
    delete next.help;
    delete next.notice;
    clearCancelledCredit(next);
    return next;
  }
  if (next.stage !== 'review') {
    throw conflict('Dismiss is available only during test review.');
  }
  if (item.feedback === undefined) {
    throw conflict('This item has no submitted response to review.');
  }
  if (item.rating !== undefined) {
    throw conflict('This item already has a confirmed rating.');
  }
  if (item.dismissed === true) {
    throw conflict('This item is already dismissed.');
  }
  item.dismissed = true;
  return advanceReviewState(next);
}

function retryPractice(next: ExerciseActivity): ExerciseActivity {
  if (next.kind !== 'practice' || next.stage !== 'feedback') {
    throw conflict('Retry is available only with released practice feedback.');
  }
  const item = currentItem(next);
  if (item.rating !== undefined || item.dismissed === true) {
    throw conflict('This item already has a confirmed result.');
  }
  const hadReference = item.feedback?.reference !== undefined;
  delete item.answer;
  delete item.selection;
  item.reasons = [];
  clearFeedbackState(item);
  if (hadReference) item.assistance = escalateAssistance(item.assistance, 'revealed');
  next.stage = 'answer';
  next.part = 0;
  delete next.help;
  delete next.notice;
  return next;
}

function guidePractice(
  next: ExerciseActivity,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (next.kind !== 'practice' || next.stage !== 'worked') {
    throw conflict('Guidance starts from the worked example.');
  }
  const item = currentItem(next);
  const question = matchingQuestion(item, questions);
  const draft = question?.draft;
  const scaffoldText = draft ? optionalHelpText(draft.scaffold) : undefined;
  const workedText = draft ? optionalHelpText(draft.worked) : undefined;
  next.stage = 'scaffold';
  const help = scaffoldText ?? workedText;
  if (help === undefined) delete next.help;
  else next.help = help;
  item.assistance = escalateAssistance(item.assistance, 'scaffold');
  delete next.notice;
  return next;
}

function independentPractice(next: ExerciseActivity): ExerciseActivity {
  if (next.kind !== 'practice' || (next.stage !== 'worked' && next.stage !== 'scaffold')) {
    throw conflict('Independent practice is available from guidance stages only.');
  }
  next.stage = 'answer';
  next.part = 0;
  delete next.help;
  delete next.notice;
  return next;
}

function hintPractice(
  next: ExerciseActivity,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (next.kind !== 'practice') {
    throw conflict('Hints are unavailable during a test.');
  }
  if (
    next.stage !== 'worked' &&
    next.stage !== 'scaffold' &&
    next.stage !== 'answer' &&
    next.stage !== 'reasoning'
  ) {
    throw conflict('Hints are not available in this stage.');
  }
  const item = currentItem(next);
  const question = matchingQuestion(item, questions);
  const draft = question?.draft;
  const hint = draft ? optionalHelpText(draft.hint) : undefined;
  const scaffold = draft ? optionalHelpText(draft.scaffold) : undefined;
  if (item.assistance === 'revealed') {
    next.notice = NOTICE_ALREADY_REVEALED;
    return next;
  }
  if (item.assistance === 'scaffold') {
    next.notice = NOTICE_NO_MORE_HINT;
    return next;
  }
  if (item.assistance === 'hint') {
    if (scaffold !== undefined) {
      next.help = scaffold;
      item.assistance = escalateAssistance(item.assistance, 'scaffold');
      delete next.notice;
      return next;
    }
    if (hint !== undefined) {
      next.help = hint;
      delete next.notice;
      return next;
    }
    delete next.help;
    next.notice = NOTICE_NO_HINT;
    return next;
  }
  if (hint !== undefined) {
    next.help = hint;
    item.assistance = escalateAssistance(item.assistance, 'hint');
    delete next.notice;
    return next;
  }
  if (scaffold !== undefined) {
    next.help = scaffold;
    item.assistance = escalateAssistance(item.assistance, 'scaffold');
    delete next.notice;
    return next;
  }
  next.notice = NOTICE_NO_HINT;
  return next;
}

function revealPractice(
  next: ExerciseActivity,
  questions: readonly (ExercisePreview | undefined)[],
): ExerciseActivity {
  if (next.kind !== 'practice') {
    throw conflict('The reference is unavailable during a test.');
  }
  if (
    next.stage !== 'worked' &&
    next.stage !== 'scaffold' &&
    next.stage !== 'answer' &&
    next.stage !== 'reasoning' &&
    next.stage !== 'feedback'
  ) {
    throw conflict('Reveal is not available in this stage.');
  }
  const item = currentItem(next);
  const question = matchingQuestion(item, questions);
  const reference = question ? optionalReferenceText(question.draft.reference) : undefined;
  if (reference === undefined) {
    throw notFound('The reference is unavailable for this question.', 'reference_unavailable');
  }
  if (
    (next.stage === 'answer' || next.stage === 'reasoning') &&
    item.reasoning.length > 0 &&
    !hasCompleteReasons(item)
  ) {
    throw conflict(
      'Submit the requested reasoning before revealing the reference.',
      'reasoning_required',
    );
  }
  next.help = boundedHelp(reference);
  item.assistance = escalateAssistance(item.assistance, 'revealed');
  delete next.notice;
  return next;
}

function boundedHelp(text: string): string {
  if (text.length <= EXERCISE_HELP_MAX_LENGTH) return text;
  return `${text.slice(0, EXERCISE_HELP_MAX_LENGTH - 1)}…`;
}

function clearCancelledCredit(activity: ExerciseActivity): void {
  for (const item of activity.items) {
    delete item.feedback;
    delete item.rating;
  }
}

function cancelActivity(next: ExerciseActivity): ExerciseActivity {
  if (next.stage === 'cancelled') {
    clearCancelledCredit(next);
    delete next.help;
    delete next.notice;
    return next;
  }
  if (next.stage === 'finished') {
    throw conflict('A finished exercise cannot be cancelled.');
  }
  if (next.kind === 'test' && (next.stage === 'summary' || next.stage === 'review')) {
    throw conflict('A submitted test cannot be cancelled; dismiss remaining review items instead.');
  }
  next.stage = 'cancelled';
  delete next.help;
  delete next.notice;
  clearCancelledCredit(next);
  return next;
}

/**
 * Starts a fresh activity over one to eight pinned items. A guided practice opens on the worked
 * demonstration; a test ignores guidance and strips any prior attempt or feedback projection.
 */
export function startExercise(
  items: ExerciseItem[],
  kind: 'practice' | 'test',
  guided: boolean,
  questions: ExercisePreview[],
): ExerciseActivity {
  if (kind !== 'practice' && kind !== 'test') {
    throw invalidRequest('Exercise activity kind is invalid.');
  }
  if (!Array.isArray(items)) throw invalidRequest('Exercise items must be a list.');
  if (items.length < EXERCISE_ITEMS_MIN || items.length > EXERCISE_ITEMS_MAX) {
    throw invalidRequest(
      `Exercise activity must contain between ${EXERCISE_ITEMS_MIN} and ${EXERCISE_ITEMS_MAX} items.`,
    );
  }
  if (typeof guided !== 'boolean') throw invalidRequest('Guided practice must be a boolean.');
  if (!Array.isArray(questions)) throw invalidRequest('Exercise questions must be a list.');

  if (kind === 'test') {
    return {
      kind,
      stage: 'answer',
      items: items.map(freshTestItem),
      index: 0,
      part: 0,
    };
  }

  const cloned = items.map(cloneItem);
  const activity: ExerciseActivity = {
    kind,
    stage: 'answer',
    items: cloned,
    index: 0,
    part: 0,
  };
  if (!guided) return activity;
  const first = cloned[0];
  if (first === undefined) throw invalidRequest('Exercise activity item is missing.');
  const question = matchingQuestion(first, questions);
  const draft = question?.draft;
  const worked = draft ? optionalHelpText(draft.worked) : undefined;
  const scaffold = draft ? optionalHelpText(draft.scaffold) : undefined;
  const help = worked ?? scaffold;
  activity.stage = 'worked';
  if (help === undefined) delete activity.help;
  else activity.help = help;
  if (help !== undefined) {
    first.assistance = escalateAssistance(first.assistance, 'scaffold');
  }
  return activity;
}

/**
 * Applies one active move without mutating the input. Parent-handled moves (`rate`, `dispute`,
 * `transfer`) preserve activity state here so the session service can apply provenance or open a
 * fresh step around the returned snapshot.
 */
export function moveExercise(
  activity: ExerciseActivity,
  move: ExerciseMove,
  questions: (ExercisePreview | undefined)[],
): ExerciseActivity {
  assertActivityShape(activity);
  if (!isRecord(move)) throw invalidRequest('Exercise move is required.');
  if (!Array.isArray(questions)) throw invalidRequest('Exercise questions must be a list.');
  const next = cloneActivity(activity);
  if (move.kind === 'cancel') return cancelActivity(next);
  if (next.stage === 'finished' || next.stage === 'cancelled') {
    throw conflict('This exercise is no longer active.');
  }
  const item = currentItem(next);
  switch (move.kind) {
    case 'respond':
      return respond(next, item, move, questions);
    case 'navigate':
      return navigateTest(next, move);
    case 'revise':
      return reviseReasoning(next, move);
    case 'finishTest':
      return finishTest(next, move, questions);
    case 'rate':
      return applyRating(next, move.outcome, questions);
    case 'guide':
      return guidePractice(next, questions);
    case 'independent':
      return independentPractice(next);
    case 'hint':
      return hintPractice(next, questions);
    case 'reveal':
      return revealPractice(next, questions);
    case 'dispute':
      if (next.stage !== 'feedback' && next.stage !== 'review') {
        throw conflict('A question can be disputed only with released feedback.');
      }
      return next;
    case 'transfer':
      if (next.kind !== 'practice' || (next.stage !== 'scaffold' && next.stage !== 'feedback')) {
        throw conflict('Transfer starts a fresh practice step from a scaffold or feedback.');
      }
      return next;
    case 'review':
      return reviewFromSummary(next);
    case 'dismiss':
      return dismiss(next);
    case 'retry':
      return retryPractice(next);
  }
}

/**
 * Advances after a confirmed rating or dismissal. Tests walk answered items one at a time and end
 * finished; practice advances to the next item or finishes. No evidence is recorded here.
 * Callers recheck the live bank before confirming a rating; this function has no preview status.
 */
export function advanceReview(
  activity: ExerciseActivity,
  outcome?: ExerciseRating,
): ExerciseActivity {
  assertActivityShape(activity);
  if (activity.stage === 'finished' || activity.stage === 'cancelled') {
    throw conflict('This exercise is no longer active.');
  }
  const next = cloneActivity(activity);
  if (outcome !== undefined) applyRating(next, outcome);
  return advanceReviewState(next);
}
