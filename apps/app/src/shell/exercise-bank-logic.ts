// New file (not derived from Paseo): pure validation and display logic for the question bank panel.

import {
  EXERCISE_GENERATION_COUNT_MAX,
  EXERCISE_GENERATION_COUNT_MIN,
  EXERCISE_HELP_MAX_LENGTH,
  EXERCISE_OPTION_MAX_LENGTH,
  EXERCISE_OPTIONS_MAX,
  EXERCISE_OPTIONS_MIN,
  EXERCISE_PROMPT_MAX_LENGTH,
  EXERCISE_REASONING_MAX,
  EXERCISE_REASONING_MIN,
  EXERCISE_REASONING_PROMPT_MAX_LENGTH,
  EXERCISE_REFERENCE_MAX_LENGTH,
  EXERCISE_SOURCE_MAX_LENGTH,
  EXERCISE_TEST_COUNT_MAX,
  EXERCISE_TEST_COUNT_MIN,
  type ExerciseDraft,
  type ExerciseFormat,
  type ExerciseJobStatus,
  type ExerciseMode,
  type ExerciseOrigin,
  type ExercisePin,
  type ExercisePreview,
  type ExerciseStatus,
  type ExerciseSummary,
} from '@ophinion/protocol/llm';

export interface ExerciseLabelOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

export const EXERCISE_MODE_OPTIONS: readonly ExerciseLabelOption<ExerciseMode>[] = Object.freeze([
  { value: 'recall', label: 'Recall' },
  { value: 'diagnostic', label: 'Diagnostic' },
  { value: 'explain', label: 'Explain' },
  { value: 'code_reading', label: 'Code reading' },
]);

export const EXERCISE_FORMAT_OPTIONS: readonly ExerciseLabelOption<ExerciseFormat>[] =
  Object.freeze([
    { value: 'answer', label: 'Written answer' },
    { value: 'choice', label: 'Single choice' },
    { value: 'multiChoice', label: 'Multiple selection' },
    { value: 'ordering', label: 'Ordering' },
  ]);

const MODE_LABELS: Readonly<Record<ExerciseMode, string>> = {
  recall: 'Recall',
  diagnostic: 'Diagnostic',
  explain: 'Explain',
  code_reading: 'Code reading',
};

const FORMAT_LABELS: Readonly<Record<ExerciseFormat, string>> = {
  answer: 'Written answer',
  choice: 'Single choice',
  multiChoice: 'Multiple selection',
  ordering: 'Ordering',
};

const ORIGIN_LABELS: Readonly<Record<ExerciseOrigin, string>> = {
  manual: 'Manual',
  sourced: 'Sourced',
  generated: 'Generated',
};

const STATUS_LABELS: Readonly<Record<ExerciseStatus, string>> = {
  approved: 'Approved',
  candidate: 'Candidate',
  private: 'Private',
  disputed: 'Disputed',
  retired: 'Retired',
  stale: 'Stale',
};

const JOB_STATUS_LABELS: Readonly<Record<ExerciseJobStatus, string>> = {
  queued: 'Queued',
  running: 'Running',
  ready: 'Ready',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const EXERCISE_BANK_ERROR_FALLBACK = 'The question bank request failed. Try again.';

const MAX_ERROR_LENGTH = 300;
const MAX_NOTICE_LENGTH = 1024;

const HTML_TAG = /<\/?[a-zA-Z][^>]*>/;
const HTML_COMMENT = /<!--/;
const POINTER_EVENT_HANDLER =
  /\bon(?:click|dblclick|mousedown|mouseup|mousemove|mouseover|mouseout|mouseenter|mouseleave)\s*=/i;
const INPUT_EVENT_HANDLER =
  /\bon(?:keydown|keyup|keypress|input|change|submit|focus|blur|reset|select)\s*=/i;
const RESOURCE_EVENT_HANDLER = /\bon(?:load|error|scroll|resize|drag|drop|wheel)\s*=/i;
const MEDIA_EVENT_HANDLER = /\bon(?:paste|copy|cut|toggle|play|pause|ended|invalid)\s*=/i;
const ANIMATION_EVENT_HANDLER = /\bon(?:touch\w*|pointer\w*|animation\w*|transition\w*)\s*=/i;
const SCRIPT_TAG = /<(?:script|style)\b/i;
const SCRIPT_CLOSE_TAG = /<\/(?:script|style)\b/i;
const JAVASCRIPT_URI = /javascript\s*:/i;
const VBSCRIPT_URI = /vbscript\s*:/i;
const HTML_DATA_URI = /data\s*:\s*text\/html/i;
const AUTOLINK = /<(?:https?:\/\/|mailto:)[^<>\s]+>|<[^<>\s@]+@[^<>\s]+>/gi;

function stripCode(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
}

/** True when authoring text contains scripts, handlers or raw HTML outside inert code spans. */
export function hasUnsafeAuthoringMarkup(text: string): boolean {
  const prose = stripCode(text).replace(AUTOLINK, ' ');
  return (
    HTML_TAG.test(prose) ||
    HTML_COMMENT.test(prose) ||
    POINTER_EVENT_HANDLER.test(prose) ||
    INPUT_EVENT_HANDLER.test(prose) ||
    RESOURCE_EVENT_HANDLER.test(prose) ||
    MEDIA_EVENT_HANDLER.test(prose) ||
    ANIMATION_EVENT_HANDLER.test(prose) ||
    SCRIPT_TAG.test(prose) ||
    SCRIPT_CLOSE_TAG.test(prose) ||
    JAVASCRIPT_URI.test(prose) ||
    VBSCRIPT_URI.test(prose) ||
    HTML_DATA_URI.test(prose)
  );
}

function unsafeMarkupMessage(field: string): string {
  return `Remove scripts, event handlers or HTML markup from ${field}.`;
}

export function exerciseModeLabel(mode: ExerciseMode): string {
  return MODE_LABELS[mode];
}

export function exerciseFormatLabel(format: ExerciseFormat): string {
  return FORMAT_LABELS[format];
}

export function exerciseOriginLabel(origin: ExerciseOrigin): string {
  return ORIGIN_LABELS[origin];
}

export function exerciseStatusLabel(status: ExerciseStatus): string {
  return STATUS_LABELS[status];
}

export function exerciseJobStatusLabel(status: ExerciseJobStatus): string {
  return JOB_STATUS_LABELS[status];
}

export function canEditExerciseStatus(status: ExerciseStatus): boolean {
  return status === 'approved' || status === 'stale';
}

export interface ExerciseRetireCopy {
  readonly title: string;
  readonly message: string;
}

export function exerciseRetireCopy(origin: ExerciseOrigin): ExerciseRetireCopy {
  if (origin === 'sourced') {
    return {
      title: 'Retire this sourced question?',
      message:
        'This sourced question and its attribution will be withdrawn, including its original prompt from past exercise cards. Confirmed results stay recorded.',
    };
  }
  return {
    title: 'Retire this question?',
    message: 'It will no longer be offered for practice. Past results keep their original prompt.',
  };
}

export function exerciseStatusBadgeTone(
  status: ExerciseStatus,
): 'success' | 'warning' | 'danger' | undefined {
  if (status === 'approved') return 'success';
  if (status === 'candidate' || status === 'stale') return 'warning';
  if (status === 'disputed') return 'danger';
  return undefined;
}

export function exerciseJobStatusBadgeTone(
  status: ExerciseJobStatus,
): 'success' | 'warning' | 'danger' | undefined {
  if (status === 'ready') return 'success';
  if (status === 'queued' || status === 'running') return 'warning';
  if (status === 'failed') return 'danger';
  return undefined;
}

export function exerciseSummaryMeta(summary: ExerciseSummary, conceptTitle: string): string {
  const title = conceptTitle.trim() || summary.conceptId;
  return [
    title,
    exerciseModeLabel(summary.mode),
    exerciseFormatLabel(summary.format),
    exerciseOriginLabel(summary.origin),
  ].join(' · ');
}

export function questionPinKey(pin: ExercisePin): string {
  return `${pin.questionId}:${pin.questionRevision}`;
}

/** Appends a later page, replacing a repeated pin in place. */
export function mergeQuestions(
  existing: readonly ExerciseSummary[],
  incoming: readonly ExerciseSummary[],
): ExerciseSummary[] {
  const merged = new Map<string, ExerciseSummary>();
  for (const item of existing) merged.set(questionPinKey(item), item);
  for (const item of incoming) merged.set(questionPinKey(item), item);
  return [...merged.values()];
}

export function exerciseErrorText(error: unknown): string {
  if (!(error instanceof Error)) return EXERCISE_BANK_ERROR_FALLBACK;
  const text = error.message.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return EXERCISE_BANK_ERROR_FALLBACK;
  if (text.length <= MAX_ERROR_LENGTH) return text;
  return `${text.slice(0, MAX_ERROR_LENGTH - 3)}...`;
}

export function boundedExerciseNotice(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_NOTICE_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_NOTICE_LENGTH - 3)}...`;
}

export interface ExerciseFormState {
  readonly conceptId: string;
  readonly mode: ExerciseMode;
  readonly format: ExerciseFormat;
  readonly prompt: string;
  readonly options: string;
  readonly key: string;
  readonly reference: string;
  readonly reasoning: string;
  readonly hint: string;
  readonly worked: string;
  readonly scaffold: string;
  readonly source: string;
}

export type ExerciseFormField = keyof ExerciseFormState;
export type ExerciseFormErrors = Partial<Record<ExerciseFormField, string>>;

export function emptyExerciseForm(): ExerciseFormState {
  return {
    conceptId: '',
    mode: 'recall',
    format: 'answer',
    prompt: '',
    options: '',
    key: '',
    reference: '',
    reasoning: '',
    hint: '',
    worked: '',
    scaffold: '',
    source: '',
  };
}

export function formFromPreview(preview: ExercisePreview): ExerciseFormState {
  const draft = preview.draft;
  return {
    conceptId: draft.conceptId,
    mode: draft.mode,
    format: draft.format,
    prompt: draft.prompt,
    options: draft.options?.join('\n') ?? '',
    key: draft.key?.join(', ') ?? '',
    reference: draft.reference,
    reasoning: draft.reasoning?.join('\n') ?? '',
    hint: draft.hint ?? '',
    worked: draft.worked ?? '',
    scaffold: draft.scaffold ?? '',
    source: draft.source ?? '',
  };
}

function parseOptions(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseKeyTokens(text: string): { readonly numbers: number[]; readonly invalid: boolean } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { numbers: [], invalid: false };
  const tokens = trimmed.split(/[\s,]+/).filter((token) => token.length > 0);
  const numbers: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return { numbers: [], invalid: true };
    numbers.push(Number(token));
  }
  return { numbers, invalid: false };
}

function sameNumberSet(values: readonly number[], expected: readonly number[]): boolean {
  if (values.length !== expected.length) return false;
  const sortedValues = [...values].sort((a, b) => a - b);
  return sortedValues.every((value, index) => value === expected[index]);
}

function validateStructuredKey(
  format: Exclude<ExerciseFormat, 'answer'>,
  options: readonly string[],
  keyText: string,
): string | undefined {
  const parsedKey = parseKeyTokens(keyText);
  if (parsedKey.invalid) return 'Enter 1-based option numbers separated by commas.';
  const count = options.length;
  if (format === 'choice') {
    if (parsedKey.numbers.length !== 1) return 'Choose exactly one answer key option.';
    const value = parsedKey.numbers[0];
    if (value === undefined || value < 1 || value > count) {
      return 'Answer key numbers must match the listed options.';
    }
    return undefined;
  }
  if (format === 'multiChoice') {
    if (parsedKey.numbers.length === 0) return 'Choose at least one answer key option.';
    if (new Set(parsedKey.numbers).size !== parsedKey.numbers.length) {
      return 'Enter each answer key number once.';
    }
    if (parsedKey.numbers.some((value) => value < 1 || value > count)) {
      return 'Answer key numbers must match the listed options.';
    }
    return undefined;
  }
  if (
    !sameNumberSet(
      parsedKey.numbers,
      [...Array(count).keys()].map((index) => index + 1),
    )
  ) {
    return 'Enter each option number once, in the correct order.';
  }
  return undefined;
}

export interface ValidateExerciseFormOptions {
  /** Editing a sourced question cannot silently drop its attributed source. */
  readonly requireSource?: boolean;
}

export interface ValidatedExerciseForm {
  readonly draft: ExerciseDraft | null;
  readonly errors: ExerciseFormErrors;
}

interface AuthoringTextRule {
  readonly maxLength: number;
  readonly tooLongMessage: string;
  readonly unsafeMessage: string;
  readonly requiredMessage?: string;
}

function validateAuthoringText(value: string, rule: AuthoringTextRule): string | undefined {
  const trimmed = value.trim();
  if (rule.requiredMessage !== undefined && trimmed.length === 0) return rule.requiredMessage;
  if (trimmed.length > rule.maxLength) return rule.tooLongMessage;
  if (trimmed.length > 0 && hasUnsafeAuthoringMarkup(trimmed)) return rule.unsafeMessage;
  return undefined;
}

function validateOptionsList(optionsList: readonly string[]): string | undefined {
  if (optionsList.length < EXERCISE_OPTIONS_MIN || optionsList.length > EXERCISE_OPTIONS_MAX) {
    return `Enter between ${EXERCISE_OPTIONS_MIN} and ${EXERCISE_OPTIONS_MAX} options, one per line.`;
  }
  if (optionsList.some((option) => option.length > EXERCISE_OPTION_MAX_LENGTH)) {
    return `Keep each option to ${EXERCISE_OPTION_MAX_LENGTH} characters or fewer.`;
  }
  if (new Set(optionsList).size !== optionsList.length) return 'Options must be distinct.';
  if (optionsList.some((option) => hasUnsafeAuthoringMarkup(option))) {
    return unsafeMarkupMessage('the options');
  }
  return undefined;
}

function validateReasoningList(reasoning: readonly string[]): string | undefined {
  if (reasoning.length > EXERCISE_REASONING_MAX) {
    return `Add between ${EXERCISE_REASONING_MIN} and ${EXERCISE_REASONING_MAX} reasoning prompts, one per line.`;
  }
  if (reasoning.some((item) => item.length > EXERCISE_REASONING_PROMPT_MAX_LENGTH)) {
    return `Keep each reasoning prompt to ${EXERCISE_REASONING_PROMPT_MAX_LENGTH} characters or fewer.`;
  }
  if (reasoning.some((item) => hasUnsafeAuthoringMarkup(item))) {
    return unsafeMarkupMessage('the reasoning prompts');
  }
  return undefined;
}

function validateStructuredForm(form: ExerciseFormState, errors: ExerciseFormErrors): void {
  if (form.format === 'answer') return;
  const optionsList = parseOptions(form.options);
  const optionError = validateOptionsList(optionsList);
  if (optionError !== undefined) errors.options = optionError;
  const keyError = validateStructuredKey(form.format, optionsList, form.key);
  if (keyError !== undefined) errors.key = keyError;
}

function validateRequiredFields(form: ExerciseFormState, errors: ExerciseFormErrors): void {
  if (form.conceptId.trim().length === 0) errors.conceptId = 'Choose a concept.';
  const promptError = validateAuthoringText(form.prompt, {
    maxLength: EXERCISE_PROMPT_MAX_LENGTH,
    requiredMessage: 'Enter a prompt.',
    tooLongMessage: `Keep the prompt to ${EXERCISE_PROMPT_MAX_LENGTH} characters or fewer.`,
    unsafeMessage: unsafeMarkupMessage('the prompt'),
  });
  if (promptError !== undefined) errors.prompt = promptError;
  const referenceError = validateAuthoringText(form.reference, {
    maxLength: EXERCISE_REFERENCE_MAX_LENGTH,
    requiredMessage: 'Enter a reference solution or rubric.',
    tooLongMessage: `Keep the reference to ${EXERCISE_REFERENCE_MAX_LENGTH} characters or fewer.`,
    unsafeMessage: unsafeMarkupMessage('the reference'),
  });
  if (referenceError !== undefined) errors.reference = referenceError;
}

function validateOptionalFields(
  form: ExerciseFormState,
  requireSource: boolean,
  errors: ExerciseFormErrors,
): void {
  const reasoningError = validateReasoningList(parseOptions(form.reasoning));
  if (reasoningError !== undefined) errors.reasoning = reasoningError;
  const helpFields: readonly (readonly [ExerciseFormField, string, string])[] = [
    ['hint', 'hint', 'the hint'],
    ['worked', 'worked example', 'the worked example'],
    ['scaffold', 'scaffold', 'the scaffold'],
  ];
  for (const [field, label, phrase] of helpFields) {
    const error = validateAuthoringText(form[field], {
      maxLength: EXERCISE_HELP_MAX_LENGTH,
      tooLongMessage: `Keep the ${label} to ${EXERCISE_HELP_MAX_LENGTH} characters or fewer.`,
      unsafeMessage: unsafeMarkupMessage(phrase),
    });
    if (error !== undefined) errors[field] = error;
  }
  const sourceError = validateAuthoringText(form.source, {
    maxLength: EXERCISE_SOURCE_MAX_LENGTH,
    tooLongMessage: `Keep the source locator to ${EXERCISE_SOURCE_MAX_LENGTH} characters or fewer.`,
    unsafeMessage: unsafeMarkupMessage('the source locator'),
    ...(requireSource && form.source.trim().length === 0
      ? { requiredMessage: 'Enter a source locator for a sourced question.' }
      : {}),
  });
  if (sourceError !== undefined) errors.source = sourceError;
}

export function validateExerciseForm(
  form: ExerciseFormState,
  options: ValidateExerciseFormOptions = {},
): ValidatedExerciseForm {
  const errors: ExerciseFormErrors = {};
  validateRequiredFields(form, errors);
  validateStructuredForm(form, errors);
  validateOptionalFields(form, options.requireSource === true, errors);

  if (Object.keys(errors).length > 0) return { draft: null, errors };

  const draft: ExerciseDraft = {
    conceptId: form.conceptId.trim(),
    mode: form.mode,
    format: form.format,
    prompt: form.prompt.trim(),
    reference: form.reference.trim(),
  };
  if (form.format !== 'answer') {
    draft.options = parseOptions(form.options);
    draft.key = parseKeyTokens(form.key).numbers;
  }
  const reasoning = parseOptions(form.reasoning);
  if (reasoning.length > 0) draft.reasoning = reasoning;
  const hint = form.hint.trim();
  if (hint.length > 0) draft.hint = hint;
  const worked = form.worked.trim();
  if (worked.length > 0) draft.worked = worked;
  const scaffold = form.scaffold.trim();
  if (scaffold.length > 0) draft.scaffold = scaffold;
  const source = form.source.trim();
  if (source.length > 0) draft.source = source;

  return { draft, errors: {} };
}

export function parseWholeNumber(
  text: string,
  min: number,
  max: number,
): { readonly value: number | null; readonly error: string | null } {
  const trimmed = text.trim();
  const error = `Enter a whole number between ${min} and ${max}.`;
  if (!/^\d+$/.test(trimmed)) return { value: null, error };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { value: null, error };
  }
  return { value, error: null };
}

export function parseTestCount(text: string): {
  readonly value: number | null;
  readonly error: string | null;
} {
  return parseWholeNumber(text, EXERCISE_TEST_COUNT_MIN, EXERCISE_TEST_COUNT_MAX);
}

export function parseGenerationCount(
  text: string,
  oneOff: boolean,
): { readonly value: number | null; readonly error: string | null } {
  const parsed = parseWholeNumber(
    text,
    EXERCISE_GENERATION_COUNT_MIN,
    EXERCISE_GENERATION_COUNT_MAX,
  );
  if (parsed.error !== null) return parsed;
  if (oneOff && parsed.value !== 1) {
    return { value: null, error: 'One-off generation requires exactly 1 question.' };
  }
  return parsed;
}

export function testScopeSummary(
  countText: string,
  conceptTitle: string | null,
  repeat: boolean,
): string {
  const parsed = parseTestCount(countText);
  let countLabel = 'No count set';
  if (parsed.value !== null) {
    const noun = parsed.value === 1 ? 'question' : 'questions';
    countLabel = `${parsed.value} ${noun}`;
  }
  const scopeLabel =
    conceptTitle === null || conceptTitle.trim().length === 0 ? 'Any concept' : conceptTitle;
  const repeatLabel = repeat ? 'Seen allowed' : 'Unseen first';
  return `${countLabel} · ${scopeLabel} · ${repeatLabel}`;
}
