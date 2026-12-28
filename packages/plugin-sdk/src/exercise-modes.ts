import type { PluginErrorCode } from '@ophinion/protocol/plugin/descriptor';
import { ATTEMPT_MODES, type AttemptMode } from '@ophinion/protocol/learning/descriptor';
import { isValidContributionId } from './extension-points.js';
import { PluginError } from './plugin-error.js';

export const EXERCISE_MODE_POINT_NAME = 'exercise.mode';
export const EXERCISE_MODE_PLUGIN_ID = 'exercise-modes';
export const EXERCISE_MODE_OWNER_MAX_LENGTH = 64;
export const EXERCISE_MODE_CRITERIA_MAX_LENGTH = 4096;
export const EXERCISE_MODE_DESCRIPTION_MAX_LENGTH = 1024;
export const EXERCISE_MODE_MAX_CONTRACTS = ATTEMPT_MODES.length;

const RESERVED_OWNERS: Readonly<Record<string, true>> = {
  core: true,
  ophinion: true,
  host: true,
  system: true,
};
const OWNER_PATTERN = /^[a-z][a-z0-9-]*$/;
const MODE_FIELDS: Readonly<Record<string, true>> = {
  owner: true,
  mode: true,
  criteria: true,
  description: true,
};

/** Educational criteria contributed for one core attempt mode (not a UI protocol). */
export interface ExerciseModeContribution {
  readonly owner: string;
  readonly mode: AttemptMode;
  readonly criteria: string;
  readonly description?: string;
}

export interface ExerciseModeValidationOptions {
  /** When set, the descriptor owner must equal the contributing plugin identifier. */
  readonly expectedOwner?: string;
  /** When set, the contribution id must name the contributed mode. */
  readonly contributionId?: string;
}

/** Extension-point contribution ids are lowercase kebab-case; modes keep their wire spelling. */
export function exerciseModeContributionId(mode: AttemptMode): string {
  return mode.replace(/_/g, '-');
}

function fail(code: PluginErrorCode, message: string): never {
  throw new PluginError(code, message);
}

function hasDisallowedControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
    if (code >= 0x7f && code <= 0x9f) return true;
  }
  return false;
}

function readDataFields(value: unknown): ReadonlyMap<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail('invalid_entry', 'Exercise mode descriptor must be a plain object.');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail('invalid_entry', 'Exercise mode descriptor must be a plain object.');
  }
  const fields = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || MODE_FIELDS[key] !== true) {
      fail('invalid_entry', 'Exercise mode descriptor contains an unknown field.');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      fail('invalid_entry', 'Exercise mode descriptor must contain plain data fields.');
    }
    fields.set(key, descriptor.value);
  }
  return fields;
}

function requiredField(fields: ReadonlyMap<string, unknown>, key: string): unknown {
  if (!fields.has(key)) {
    fail('invalid_entry', `Exercise mode descriptor is missing the "${key}" field.`);
  }
  return fields.get(key);
}

function readText(fields: ReadonlyMap<string, unknown>, key: string, maxLength: number): string {
  const value = requiredField(fields, key);
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > maxLength ||
    hasDisallowedControl(value)
  ) {
    fail('invalid_entry', `Exercise mode "${key}" is missing or out of bounds.`);
  }
  return value;
}

function readOwner(
  fields: ReadonlyMap<string, unknown>,
  expectedOwner: string | undefined,
): string {
  const owner = requiredField(fields, 'owner');
  if (
    typeof owner !== 'string' ||
    owner.length === 0 ||
    owner.length > EXERCISE_MODE_OWNER_MAX_LENGTH ||
    !OWNER_PATTERN.test(owner)
  ) {
    fail('invalid_identifier', 'Exercise mode owner is invalid.');
  }
  if (RESERVED_OWNERS[owner] === true) {
    fail('invalid_identifier', 'Exercise mode owner is reserved.');
  }
  if (expectedOwner !== undefined && owner !== expectedOwner) {
    fail('invalid_identifier', 'Exercise mode owner must match the contributing plugin.');
  }
  return owner;
}

function readMode(fields: ReadonlyMap<string, unknown>): AttemptMode {
  const mode = requiredField(fields, 'mode');
  if (typeof mode !== 'string' || !ATTEMPT_MODES.includes(mode as AttemptMode)) {
    fail('invalid_entry', 'Exercise mode is not a supported attempt mode.');
  }
  return mode as AttemptMode;
}

/**
 * Validates, bounds and freezes an exercise mode contribution. Rejects unknown fields,
 * accessors, callbacks and non-metadata values so criteria stay inert readable data.
 */
export function validateExerciseModeContribution(
  value: unknown,
  options: ExerciseModeValidationOptions = {},
): ExerciseModeContribution {
  const fields = readDataFields(value);
  const owner = readOwner(fields, options.expectedOwner);
  const mode = readMode(fields);
  const criteria = readText(fields, 'criteria', EXERCISE_MODE_CRITERIA_MAX_LENGTH);
  const description = fields.has('description')
    ? readText(fields, 'description', EXERCISE_MODE_DESCRIPTION_MAX_LENGTH)
    : undefined;

  if (options.contributionId !== undefined) {
    const normalizedId = exerciseModeContributionId(mode);
    const validId =
      isValidContributionId(normalizedId) &&
      (options.contributionId === normalizedId || options.contributionId === mode);
    if (!validId) {
      fail('invalid_identifier', 'Exercise mode contribution id must name the contributed mode.');
    }
  }

  const normalized: ExerciseModeContribution = {
    owner,
    mode,
    criteria,
    ...(description !== undefined ? { description } : {}),
  };
  return Object.freeze(normalized);
}

function firstPartyMode(
  mode: AttemptMode,
  description: string,
  criteria: string,
): ExerciseModeContribution {
  return validateExerciseModeContribution(
    { owner: EXERCISE_MODE_PLUGIN_ID, mode, criteria, description },
    {
      expectedOwner: EXERCISE_MODE_PLUGIN_ID,
      contributionId: exerciseModeContributionId(mode),
    },
  );
}

/** Built-in educational criteria for the four core attempt modes. */
export const FIRST_PARTY_EXERCISE_MODES: readonly ExerciseModeContribution[] = Object.freeze([
  firstPartyMode(
    'diagnostic',
    'Placement check for prior knowledge.',
    'Checks prior knowledge before instruction. Requires no self-explanation and grants no new mastery; outcomes only orient the learning plan.',
  ),
  firstPartyMode(
    'recall',
    'Retrieval practice with a required explanation.',
    "Requires the learner's own nonblank explanation before confirmation, even when the response is a choice. Only explicit confirmation records one recall attempt.",
  ),
  firstPartyMode(
    'explain',
    'Reasoning-focused explanation exercise.',
    "Assesses the learner's reasoning in their own words against criteria rather than exact phrasing; alternative valid explanations are accepted.",
  ),
  firstPartyMode(
    'code_reading',
    'Inert code prediction or execution-order reading.',
    "Presents code as inert text and checks predicted output or execution order plus the learner's reasoning; never executes code or requests a runner.",
  ),
]);
