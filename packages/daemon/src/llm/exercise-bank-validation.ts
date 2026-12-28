// Exercise-bank draft validation: the wire `ExerciseDraftSchema` is the single grammar. This
// module adds redaction, whitespace normalization, provenance-origin rules and content fingerprints.

import {
  ExerciseDraftSchema,
  type ExerciseDraft,
  type ExerciseOrigin,
} from '@ophinion/protocol/llm';
import { GatewayError, type GatewayErrorInit } from './errors.js';
import { canonicalJson, sha256Hex } from './task-store.js';

export type RedactText = (text: string) => string;

export const EXERCISE_BANK_DOMAIN_CODES = {
  invalidInput: 'exercise.invalid_input',
  duplicate: 'exercise.duplicate',
  sourceNotAllowed: 'exercise.source_not_allowed',
  sourceRequired: 'exercise.source_required',
  operationConflict: 'exercise.operation_conflict',
  questionNotFound: 'exercise.question_not_found',
  inspectionRequired: 'exercise.inspection_required',
  staleRevision: 'exercise.stale_revision',
  revisionMismatch: 'exercise.revision_mismatch',
  withdrawn: 'exercise.withdrawn',
  invalidState: 'exercise.invalid_state',
  conceptMissing: 'learning.concept_missing',
  conceptStale: 'learning.concept_version_mismatch',
} as const;

function gatewayError(init: GatewayErrorInit): GatewayError {
  return new GatewayError(init);
}

export function exerciseInvalidError(
  message: string,
  domainCode: string = EXERCISE_BANK_DOMAIN_CODES.invalidInput,
): GatewayError {
  return gatewayError({ code: 'invalid_request', message, domainCode });
}

export function exerciseConflictError(message: string, domainCode: string): GatewayError {
  return gatewayError({ code: 'conflict', message, domainCode });
}

export function exerciseNotFoundError(
  message = 'Exercise question not found.',
  domainCode: string = EXERCISE_BANK_DOMAIN_CODES.questionNotFound,
): GatewayError {
  return gatewayError({ code: 'not_found', message, domainCode });
}

export function exerciseInternalError(
  message = 'The exercise bank could not complete the request.',
): GatewayError {
  return gatewayError({ code: 'internal', message });
}

const IDENTIFIER_MAX_LENGTH = 128;

export function normalizeIdentifier(
  raw: unknown,
  label: string,
  maxLength = IDENTIFIER_MAX_LENGTH,
): string {
  if (typeof raw !== 'string') {
    throw exerciseInvalidError(`Invalid exercise request: ${label} must be a string.`);
  }
  if (raw.length === 0 || raw.length > maxLength || raw.trim().length === 0) {
    throw exerciseInvalidError(`Invalid exercise request: ${label} is out of bounds.`);
  }
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      throw exerciseInvalidError(`Invalid exercise request: ${label} contains control characters.`);
    }
  }
  return raw;
}

export function normalizeOptionalIdentifier(
  raw: unknown,
  label: string,
  maxLength = IDENTIFIER_MAX_LENGTH,
): string | undefined {
  if (raw === undefined) return undefined;
  return normalizeIdentifier(raw, label, maxLength);
}

export function normalizeOperationId(raw: unknown): string {
  return normalizeIdentifier(raw, 'operationId');
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

function assertControls(value: string, allowLineWhitespace: boolean, label: string): void {
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code === undefined) continue;
    if (code === 0x09 || (code === 0x0a && allowLineWhitespace)) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      throw exerciseInvalidError(`Invalid exercise draft: ${label} contains control characters.`);
    }
  }
}

function redactTextValue(text: string, redactText: RedactText): string {
  let redacted: unknown;
  try {
    redacted = redactText(text);
  } catch {
    throw exerciseInternalError('Exercise text redaction failed.');
  }
  if (typeof redacted !== 'string') {
    throw exerciseInternalError('Exercise text redaction failed.');
  }
  return normalizeNewlines(redacted).trim();
}

function normalizeText(
  value: string,
  redactText: RedactText,
  label: string,
  allowLineWhitespace: boolean,
): string {
  const normalized = normalizeNewlines(value).trim();
  assertControls(normalized, allowLineWhitespace, label);
  const redacted = redactTextValue(normalized, redactText);
  assertControls(redacted, allowLineWhitespace, label);
  return redacted;
}

function draftSchemaMessage(issues: readonly { code: string; message: string }[]): string {
  const issue = issues[0];
  if (issue === undefined) return 'fields do not match the exercise schema';
  if (issue.code === 'unrecognized_keys') return 'unknown fields are not allowed';
  return issue.message.replace(/\s+/g, ' ').slice(0, 160);
}

function parseDraftSchema(value: unknown): ExerciseDraft {
  const parsed = ExerciseDraftSchema.safeParse(value);
  if (!parsed.success) {
    throw exerciseInvalidError(
      `Invalid exercise draft: ${draftSchemaMessage(parsed.error.issues)}.`,
    );
  }
  return parsed.data;
}

function normalizeDraftFields(draft: ExerciseDraft, redactText: RedactText): ExerciseDraft {
  const prompt = normalizeText(draft.prompt, redactText, 'prompt', true);
  const reference = normalizeText(draft.reference, redactText, 'reference', true);
  const options = draft.options?.map((option, index) =>
    normalizeText(option, redactText, `option ${index + 1}`, false),
  );
  const reasoning = draft.reasoning?.map((entry, index) =>
    normalizeText(entry, redactText, `reasoning prompt ${index + 1}`, true),
  );
  const hint =
    draft.hint === undefined ? undefined : normalizeText(draft.hint, redactText, 'hint', true);
  const worked =
    draft.worked === undefined
      ? undefined
      : normalizeText(draft.worked, redactText, 'worked', true);
  const scaffold =
    draft.scaffold === undefined
      ? undefined
      : normalizeText(draft.scaffold, redactText, 'scaffold', true);
  const source =
    draft.source === undefined
      ? undefined
      : normalizeText(draft.source, redactText, 'source', false);
  return {
    conceptId: draft.conceptId,
    mode: draft.mode,
    format: draft.format,
    prompt,
    ...(options === undefined ? {} : { options }),
    ...(draft.key === undefined ? {} : { key: [...draft.key] }),
    reference,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(hint === undefined ? {} : { hint }),
    ...(worked === undefined ? {} : { worked }),
    ...(scaffold === undefined ? {} : { scaffold }),
    ...(source === undefined ? {} : { source }),
  };
}

export interface DraftOriginContext {
  requestedOrigin?: ExerciseOrigin;
  existingOrigin?: ExerciseOrigin;
}

export interface ValidatedExerciseDraft {
  draft: ExerciseDraft;
  origin: ExerciseOrigin;
  fingerprint: string;
}

function fingerprintText(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

/** Stable fingerprint over the pedagogical content; whitespace-only edits collide. */
export function exerciseDraftFingerprint(draft: ExerciseDraft): string {
  return sha256Hex(
    canonicalJson({
      conceptId: draft.conceptId,
      mode: draft.mode,
      format: draft.format,
      prompt: fingerprintText(draft.prompt),
      options: draft.options === undefined ? null : draft.options.map(fingerprintText),
    }),
  );
}

function resolveOrigin(source: string | undefined, context: DraftOriginContext): ExerciseOrigin {
  if (context.requestedOrigin === 'generated' || context.existingOrigin === 'generated') {
    if (source !== undefined) {
      throw exerciseInvalidError(
        'Invalid exercise draft: generated questions cannot claim a source locator.',
        EXERCISE_BANK_DOMAIN_CODES.sourceNotAllowed,
      );
    }
    return 'generated';
  }
  if (context.existingOrigin === 'sourced') {
    if (source === undefined) {
      throw exerciseInvalidError(
        'Invalid exercise draft: sourced questions require a source locator.',
        EXERCISE_BANK_DOMAIN_CODES.sourceRequired,
      );
    }
    return 'sourced';
  }
  return source === undefined ? 'manual' : 'sourced';
}

export function normalizeExerciseDraft(
  raw: unknown,
  redactText: RedactText,
  context: DraftOriginContext = {},
): ValidatedExerciseDraft {
  const wireDraft = parseDraftSchema(raw);
  const normalized = normalizeDraftFields(wireDraft, redactText);
  // Re-run the wire schema after trimming and redaction so bounds, markup safety and option
  // distinctness are checked on the exact bytes that will be stored.
  const draft = parseDraftSchema(normalized);
  const origin = resolveOrigin(draft.source, context);
  return { draft, origin, fingerprint: exerciseDraftFingerprint(draft) };
}

export function validateExerciseDraft(
  raw: unknown,
  options: {
    redactText?: RedactText;
    requestedOrigin?: ExerciseOrigin;
    existingOrigin?: ExerciseOrigin;
  } = {},
): ExerciseDraft {
  const redactText = options.redactText ?? ((text: string) => text);
  return normalizeExerciseDraft(raw, redactText, {
    ...(options.requestedOrigin === undefined ? {} : { requestedOrigin: options.requestedOrigin }),
    ...(options.existingOrigin === undefined ? {} : { existingOrigin: options.existingOrigin }),
  }).draft;
}

export function sameExerciseDraft(left: ExerciseDraft, right: ExerciseDraft): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
