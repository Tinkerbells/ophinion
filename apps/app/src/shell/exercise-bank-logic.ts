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
import { englishTranslate, type MessageId, type Translate } from '@ophinion/ui/messages';

export interface ExerciseLabelOption<T extends string> {
  readonly value: T;
  readonly label: string;
}

const MODE_MESSAGES: Readonly<Record<ExerciseMode, MessageId>> = {
  recall: 'modeRecall',
  diagnostic: 'modeDiagnosticCopy',
  explain: 'modeExplain',
  code_reading: 'modeCodeReading',
};

const FORMAT_MESSAGES: Readonly<Record<ExerciseFormat, MessageId>> = {
  answer: 'formatWrittenAnswer',
  choice: 'formatChoice',
  multiChoice: 'formatMultiChoice',
  ordering: 'formatOrdering',
};

const ORIGIN_MESSAGES: Readonly<Record<ExerciseOrigin, MessageId>> = {
  manual: 'originManual',
  sourced: 'originSourced',
  generated: 'originGenerated',
};

const STATUS_MESSAGES: Readonly<Record<ExerciseStatus, MessageId>> = {
  approved: 'exerciseStatusApproved',
  candidate: 'exerciseStatusCandidate',
  private: 'exerciseStatusPrivate',
  disputed: 'exerciseStatusDisputed',
  retired: 'exerciseStatusRetired',
  stale: 'exerciseStatusStale',
};

const JOB_STATUS_MESSAGES: Readonly<Record<ExerciseJobStatus, MessageId>> = {
  queued: 'exerciseJobQueued',
  running: 'exerciseJobRunning',
  ready: 'exerciseJobReady',
  failed: 'exerciseJobFailed',
  cancelled: 'exerciseJobCancelled',
};

export function exerciseModeOptions(
  t: Translate = englishTranslate,
): readonly ExerciseLabelOption<ExerciseMode>[] {
  return (['recall', 'diagnostic', 'explain', 'code_reading'] as const).map((value) => ({
    value,
    label: t(MODE_MESSAGES[value]),
  }));
}

export function exerciseFormatOptions(
  t: Translate = englishTranslate,
): readonly ExerciseLabelOption<ExerciseFormat>[] {
  return (['answer', 'choice', 'multiChoice', 'ordering'] as const).map((value) => ({
    value,
    label: t(FORMAT_MESSAGES[value]),
  }));
}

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

function unsafeMarkupMessage(field: string, t: Translate): string {
  return t('unsafeMarkup', { field });
}

export function exerciseModeLabel(mode: ExerciseMode, t: Translate = englishTranslate): string {
  return t(MODE_MESSAGES[mode]);
}

export function exerciseFormatLabel(
  format: ExerciseFormat,
  t: Translate = englishTranslate,
): string {
  return t(FORMAT_MESSAGES[format]);
}

export function exerciseOriginLabel(
  origin: ExerciseOrigin,
  t: Translate = englishTranslate,
): string {
  return t(ORIGIN_MESSAGES[origin]);
}

export function exerciseStatusLabel(
  status: ExerciseStatus,
  t: Translate = englishTranslate,
): string {
  return t(STATUS_MESSAGES[status]);
}

export function exerciseJobStatusLabel(
  status: ExerciseJobStatus,
  t: Translate = englishTranslate,
): string {
  return t(JOB_STATUS_MESSAGES[status]);
}

export function canEditExerciseStatus(status: ExerciseStatus): boolean {
  return status === 'approved' || status === 'stale';
}

export interface ExerciseRetireCopy {
  readonly title: string;
  readonly message: string;
}

export function exerciseRetireCopy(
  origin: ExerciseOrigin,
  t: Translate = englishTranslate,
): ExerciseRetireCopy {
  if (origin === 'sourced') {
    return { title: t('retireSourcedTitle'), message: t('retireSourcedMessage') };
  }
  return { title: t('retireQuestionTitle'), message: t('retireQuestionMessage') };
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

export function exerciseSummaryMeta(
  summary: ExerciseSummary,
  conceptTitle: string,
  t: Translate = englishTranslate,
): string {
  const title = conceptTitle.trim() || summary.conceptId;
  return [
    title,
    exerciseModeLabel(summary.mode, t),
    exerciseFormatLabel(summary.format, t),
    exerciseOriginLabel(summary.origin, t),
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
  t: Translate,
): string | undefined {
  const parsedKey = parseKeyTokens(keyText);
  if (parsedKey.invalid) return t('keyNumbersCommaSeparated');
  const count = options.length;
  if (format === 'choice') {
    if (parsedKey.numbers.length !== 1) return t('keyChooseExactlyOne');
    const value = parsedKey.numbers[0];
    if (value === undefined || value < 1 || value > count) return t('keyNumbersMatchOptions');
    return undefined;
  }
  if (format === 'multiChoice') {
    if (parsedKey.numbers.length === 0) return t('keyChooseAtLeastOne');
    if (new Set(parsedKey.numbers).size !== parsedKey.numbers.length) {
      return t('keyEachNumberOnce');
    }
    if (parsedKey.numbers.some((value) => value < 1 || value > count)) {
      return t('keyNumbersMatchOptions');
    }
    return undefined;
  }
  if (
    !sameNumberSet(
      parsedKey.numbers,
      [...Array(count).keys()].map((index) => index + 1),
    )
  ) {
    return t('keyEachOptionOnceInOrder');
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

function validateOptionsList(optionsList: readonly string[], t: Translate): string | undefined {
  if (optionsList.length < EXERCISE_OPTIONS_MIN || optionsList.length > EXERCISE_OPTIONS_MAX) {
    return t('optionsCountRange', { min: EXERCISE_OPTIONS_MIN, max: EXERCISE_OPTIONS_MAX });
  }
  if (optionsList.some((option) => option.length > EXERCISE_OPTION_MAX_LENGTH)) {
    return t('optionsMaxLength', { max: EXERCISE_OPTION_MAX_LENGTH });
  }
  if (new Set(optionsList).size !== optionsList.length) return t('optionsDistinct');
  if (optionsList.some((option) => hasUnsafeAuthoringMarkup(option))) {
    return unsafeMarkupMessage(t('fieldOptionsNoun'), t);
  }
  return undefined;
}

function validateReasoningList(reasoning: readonly string[], t: Translate): string | undefined {
  if (reasoning.length > EXERCISE_REASONING_MAX) {
    return t('reasoningCountRange', {
      min: EXERCISE_REASONING_MIN,
      max: EXERCISE_REASONING_MAX,
    });
  }
  if (reasoning.some((item) => item.length > EXERCISE_REASONING_PROMPT_MAX_LENGTH)) {
    return t('reasoningMaxLength', { max: EXERCISE_REASONING_PROMPT_MAX_LENGTH });
  }
  if (reasoning.some((item) => hasUnsafeAuthoringMarkup(item))) {
    return unsafeMarkupMessage(t('fieldReasoningNoun'), t);
  }
  return undefined;
}

function validateStructuredForm(
  form: ExerciseFormState,
  errors: ExerciseFormErrors,
  t: Translate,
): void {
  if (form.format === 'answer') return;
  const optionsList = parseOptions(form.options);
  const optionError = validateOptionsList(optionsList, t);
  if (optionError !== undefined) errors.options = optionError;
  const keyError = validateStructuredKey(form.format, optionsList, form.key, t);
  if (keyError !== undefined) errors.key = keyError;
}

function validateRequiredFields(
  form: ExerciseFormState,
  errors: ExerciseFormErrors,
  t: Translate,
): void {
  if (form.conceptId.trim().length === 0) errors.conceptId = t('chooseConceptError');
  const promptError = validateAuthoringText(form.prompt, {
    maxLength: EXERCISE_PROMPT_MAX_LENGTH,
    requiredMessage: t('promptRequired'),
    tooLongMessage: t('promptTooLong', { max: EXERCISE_PROMPT_MAX_LENGTH }),
    unsafeMessage: unsafeMarkupMessage(t('fieldPromptNoun'), t),
  });
  if (promptError !== undefined) errors.prompt = promptError;
  const referenceError = validateAuthoringText(form.reference, {
    maxLength: EXERCISE_REFERENCE_MAX_LENGTH,
    requiredMessage: t('referenceRequired'),
    tooLongMessage: t('referenceTooLong', { max: EXERCISE_REFERENCE_MAX_LENGTH }),
    unsafeMessage: unsafeMarkupMessage(t('fieldReferenceNoun'), t),
  });
  if (referenceError !== undefined) errors.reference = referenceError;
}

function validateOptionalFields(
  form: ExerciseFormState,
  requireSource: boolean,
  errors: ExerciseFormErrors,
  t: Translate,
): void {
  const reasoningError = validateReasoningList(parseOptions(form.reasoning), t);
  if (reasoningError !== undefined) errors.reasoning = reasoningError;
  const helpFields: readonly (readonly [ExerciseFormField, string, string])[] = [
    ['hint', 'fieldHintNoun', 'hint'],
    ['worked', 'fieldWorkedNoun', 'worked'],
    ['scaffold', 'fieldScaffoldNoun', 'scaffold'],
  ];
  for (const [field, phraseKey] of helpFields) {
    const error = validateAuthoringText(form[field], {
      maxLength: EXERCISE_HELP_MAX_LENGTH,
      tooLongMessage: t('helpTooLong', {
        label: t(phraseKey as 'fieldHintNoun' | 'fieldWorkedNoun' | 'fieldScaffoldNoun'),
        max: EXERCISE_HELP_MAX_LENGTH,
      }),
      unsafeMessage: unsafeMarkupMessage(
        t(phraseKey as 'fieldHintNoun' | 'fieldWorkedNoun' | 'fieldScaffoldNoun'),
        t,
      ),
    });
    if (error !== undefined) errors[field] = error;
  }
  const sourceError = validateAuthoringText(form.source, {
    maxLength: EXERCISE_SOURCE_MAX_LENGTH,
    tooLongMessage: t('sourceTooLong', { max: EXERCISE_SOURCE_MAX_LENGTH }),
    unsafeMessage: unsafeMarkupMessage(t('fieldSourceNoun'), t),
    ...(requireSource && form.source.trim().length === 0
      ? { requiredMessage: t('sourceRequired') }
      : {}),
  });
  if (sourceError !== undefined) errors.source = sourceError;
}

export function validateExerciseForm(
  form: ExerciseFormState,
  options: ValidateExerciseFormOptions = {},
  t: Translate = englishTranslate,
): ValidatedExerciseForm {
  const errors: ExerciseFormErrors = {};
  validateRequiredFields(form, errors, t);
  validateStructuredForm(form, errors, t);
  validateOptionalFields(form, options.requireSource === true, errors, t);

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
  t: Translate = englishTranslate,
): { readonly value: number | null; readonly error: string | null } {
  const trimmed = text.trim();
  const error = t('wholeNumberRange', { min, max });
  if (!/^\d+$/.test(trimmed)) return { value: null, error };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return { value: null, error };
  }
  return { value, error: null };
}

export function parseTestCount(
  text: string,
  t: Translate = englishTranslate,
): { readonly value: number | null; readonly error: string | null } {
  return parseWholeNumber(text, EXERCISE_TEST_COUNT_MIN, EXERCISE_TEST_COUNT_MAX, t);
}

export function parseGenerationCount(
  text: string,
  oneOff: boolean,
  t: Translate = englishTranslate,
): { readonly value: number | null; readonly error: string | null } {
  const parsed = parseWholeNumber(
    text,
    EXERCISE_GENERATION_COUNT_MIN,
    EXERCISE_GENERATION_COUNT_MAX,
    t,
  );
  if (parsed.error !== null) return parsed;
  if (oneOff && parsed.value !== 1) {
    return { value: null, error: t('oneOffRequiresOne') };
  }
  return parsed;
}

export function testScopeSummary(
  countText: string,
  conceptTitle: string | null,
  repeat: boolean,
  t: Translate = englishTranslate,
): string {
  const parsed = parseTestCount(countText, t);
  let countLabel = t('noCountSet');
  if (parsed.value !== null) {
    countLabel = t('questionCount', { count: parsed.value });
  }
  const scopeLabel =
    conceptTitle === null || conceptTitle.trim().length === 0 ? t('anyConcept') : conceptTitle;
  const repeatLabel = repeat ? t('seenAllowed') : t('unseenFirst');
  return `${countLabel} · ${scopeLabel} · ${repeatLabel}`;
}
