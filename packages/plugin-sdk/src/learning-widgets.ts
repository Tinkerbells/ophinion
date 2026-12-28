import type { PluginErrorCode } from '@ophinion/protocol/plugin/descriptor';
import { isValidContributionId } from './extension-points.js';
import { PluginError } from './plugin-error.js';

export const LEARNING_WIDGET_POINT_NAME = 'learning.widget';
export const LEARNING_WIDGET_VERSION = 1 as const;
export const LEARNING_WIDGET_OWNER_MAX_LENGTH = 64;
export const LEARNING_WIDGET_NAME_MAX_LENGTH = 32;
export const LEARNING_WIDGET_DESCRIPTION_MAX_LENGTH = 1024;
export const LEARNING_WIDGET_EXAMPLE_MAX_LENGTH = 4096;
export const LEARNING_WIDGET_FALLBACK_MAX_LENGTH = 2048;
export const LEARNING_WIDGET_EVENTS_MAX_COUNT = 4;
export const LEARNING_WIDGET_EVENT_MAX_LENGTH = 64;
export const LEARNING_WIDGET_MAX_CONTRACTS = 32;

export const LEARNING_WIDGET_KINDS = ['ordering', 'matching', 'codeTrace'] as const;
export type LearningWidgetKind = (typeof LEARNING_WIDGET_KINDS)[number];

export const LEARNING_WIDGET_EVENT_NAMES = ['selection.change'] as const;
export type LearningWidgetEventName = (typeof LEARNING_WIDGET_EVENT_NAMES)[number];

/** Built-in message elements and privileged actions that a contribution cannot replace. */
export const LEARNING_WIDGET_RESERVED_NAMES = [
  'markdown',
  'exercise',
  'choice',
  'multichoice',
  'option',
  'input',
  'answer',
  'hint',
  'reveal',
  'submit',
  'continue',
  'confirm',
  'skip',
  'begin',
  'rate',
  'rating',
] as const;

const RESERVED_NAMES: Readonly<Record<string, true>> = {
  markdown: true,
  exercise: true,
  choice: true,
  multichoice: true,
  option: true,
  input: true,
  answer: true,
  hint: true,
  reveal: true,
  submit: true,
  continue: true,
  confirm: true,
  skip: true,
  begin: true,
  rate: true,
  rating: true,
};
const RESERVED_OWNERS: Readonly<Record<string, true>> = {
  core: true,
  ophinion: true,
  host: true,
  system: true,
};
const APPROVED_EVENTS: Readonly<Record<string, true>> = {
  'selection.change': true,
};
const DESCRIPTOR_FIELDS: Readonly<Record<string, true>> = {
  owner: true,
  name: true,
  version: true,
  kind: true,
  description: true,
  example: true,
  events: true,
  fallback: true,
};
const OWNER_PATTERN = /^[a-z][a-z0-9-]*$/;
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
const REFERENCE_PATTERN = /^([a-z][a-z0-9-]*)\/([A-Za-z][A-Za-z0-9-]*)@([1-9]\d*)$/;
const EVENT_INDEX_PATTERN = /^(0|[1-9]\d*)$/;

/** Versioned, owner-qualified metadata for one native learning widget. */
export interface LearningWidgetContribution {
  readonly owner: string;
  readonly name: string;
  readonly version: 1;
  readonly kind: LearningWidgetKind;
  readonly description: string;
  readonly example: string;
  readonly events: readonly string[];
  readonly fallback: string;
}

export interface LearningWidgetReference {
  readonly owner: string;
  readonly name: string;
  readonly version: number;
}

export interface LearningWidgetValidationOptions {
  /** When set, the descriptor owner must equal the contributing plugin identifier. */
  readonly expectedOwner?: string;
  /** When set, the registration identifier must equal the lowercased widget name. */
  readonly contributionId?: string;
}

export function learningWidgetReference(reference: LearningWidgetReference): string {
  return `${reference.owner}/${reference.name}@${reference.version}`;
}

export function parseLearningWidgetReference(value: string): LearningWidgetReference | undefined {
  const match = REFERENCE_PATTERN.exec(value);
  if (!match) return undefined;
  const owner = match[1];
  const name = match[2];
  const version = Number(match[3]);
  if (owner === undefined || name === undefined || !Number.isSafeInteger(version)) return undefined;
  return Object.freeze({ owner, name, version });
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
    fail('invalid_entry', 'Learning widget descriptor must be a plain object.');
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail('invalid_entry', 'Learning widget descriptor must be a plain object.');
  }
  const fields = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || DESCRIPTOR_FIELDS[key] !== true) {
      fail('invalid_entry', 'Learning widget descriptor contains an unknown field.');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      fail('invalid_entry', 'Learning widget descriptor must contain plain data fields.');
    }
    fields.set(key, descriptor.value);
  }
  return fields;
}

function requiredField(fields: ReadonlyMap<string, unknown>, key: string): unknown {
  if (!fields.has(key)) {
    fail('invalid_entry', `Learning widget descriptor is missing the "${key}" field.`);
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
    fail('invalid_entry', `Learning widget "${key}" is missing or out of bounds.`);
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
    owner.length > LEARNING_WIDGET_OWNER_MAX_LENGTH ||
    !OWNER_PATTERN.test(owner)
  ) {
    fail('invalid_identifier', 'Learning widget owner is invalid.');
  }
  if (RESERVED_OWNERS[owner] === true) {
    fail('invalid_identifier', 'Learning widget owner is reserved.');
  }
  if (expectedOwner !== undefined && owner !== expectedOwner) {
    fail('invalid_identifier', 'Learning widget owner must match the contributing plugin.');
  }
  return owner;
}

function readName(fields: ReadonlyMap<string, unknown>): string {
  const name = requiredField(fields, 'name');
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > LEARNING_WIDGET_NAME_MAX_LENGTH ||
    !NAME_PATTERN.test(name)
  ) {
    fail('invalid_identifier', 'Learning widget name is invalid.');
  }
  if (RESERVED_NAMES[name.toLowerCase()] === true) {
    fail('invalid_identifier', 'Learning widget name is reserved.');
  }
  return name;
}

function readVersion(fields: ReadonlyMap<string, unknown>): 1 {
  const version = requiredField(fields, 'version');
  if (typeof version !== 'number') {
    fail('invalid_entry', 'Learning widget version must be a number.');
  }
  if (version !== LEARNING_WIDGET_VERSION) {
    fail('incompatible_version', `Unsupported learning widget version: ${version}.`);
  }
  return LEARNING_WIDGET_VERSION;
}

function readKind(fields: ReadonlyMap<string, unknown>): LearningWidgetKind {
  const kind = requiredField(fields, 'kind');
  if (typeof kind !== 'string' || !LEARNING_WIDGET_KINDS.includes(kind as LearningWidgetKind)) {
    fail('invalid_entry', 'Learning widget kind is invalid.');
  }
  return kind as LearningWidgetKind;
}

function readEventItems(value: unknown[]): string[] {
  const events: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) {
      fail('invalid_entry', 'Learning widget events must be a plain bounded list.');
    }
    const event: unknown = value[index];
    if (
      typeof event !== 'string' ||
      event.length === 0 ||
      event.length > LEARNING_WIDGET_EVENT_MAX_LENGTH ||
      APPROVED_EVENTS[event] !== true
    ) {
      fail('invalid_entry', 'Learning widget declares an unapproved event.');
    }
    if (seen.has(event)) {
      fail('invalid_entry', 'Learning widget events must be unique.');
    }
    seen.add(event);
    events.push(event);
  }
  return events;
}

function readEvents(
  fields: ReadonlyMap<string, unknown>,
  kind: LearningWidgetKind,
): readonly string[] {
  const value = requiredField(fields, 'events');
  if (!Array.isArray(value)) {
    fail('invalid_entry', 'Learning widget events must be an array.');
  }
  if (value.length > LEARNING_WIDGET_EVENTS_MAX_COUNT) {
    fail('invalid_entry', 'Learning widget declares too many events.');
  }
  for (const key of Reflect.ownKeys(value)) {
    if (key === 'length') continue;
    if (typeof key !== 'string' || !EVENT_INDEX_PATTERN.test(key) || Number(key) >= value.length) {
      fail('invalid_entry', 'Learning widget events must be a plain bounded list.');
    }
  }
  const events = readEventItems(value);
  if (kind === 'codeTrace') {
    if (events.length !== 0) {
      fail('invalid_entry', 'CodeTrace is static and must not declare events.');
    }
  } else if (events.length !== 1 || events[0] !== 'selection.change') {
    fail('invalid_entry', 'Interactive learning widgets must declare the selection.change event.');
  }
  return Object.freeze(events);
}

/**
 * Validates, bounds and freezes a host widget contribution. Rejects unknown fields, accessors,
 * callbacks and unapproved events so serialized metadata can never carry executable behavior.
 */
export function validateLearningWidgetContribution(
  value: unknown,
  options: LearningWidgetValidationOptions = {},
): LearningWidgetContribution {
  const fields = readDataFields(value);
  const owner = readOwner(fields, options.expectedOwner);
  const name = readName(fields);
  const version = readVersion(fields);
  const kind = readKind(fields);
  const events = readEvents(fields, kind);
  const description = readText(fields, 'description', LEARNING_WIDGET_DESCRIPTION_MAX_LENGTH);
  const example = readText(fields, 'example', LEARNING_WIDGET_EXAMPLE_MAX_LENGTH);
  const fallback = readText(fields, 'fallback', LEARNING_WIDGET_FALLBACK_MAX_LENGTH);

  if (options.contributionId !== undefined) {
    const expectedId = name.toLowerCase();
    if (!isValidContributionId(options.contributionId) || options.contributionId !== expectedId) {
      fail('invalid_identifier', 'Learning widget contribution id must equal the lowercased name.');
    }
  }

  const normalized: LearningWidgetContribution = {
    owner,
    name,
    version,
    kind,
    description,
    example,
    events,
    fallback,
  };
  return Object.freeze(normalized);
}

function firstPartyWidget(
  name: string,
  kind: LearningWidgetKind,
  description: string,
  example: string,
  events: readonly string[],
  fallback: string,
): LearningWidgetContribution {
  return validateLearningWidgetContribution(
    { owner: 'ai-tutor', name, version: 1, kind, description, example, events, fallback },
    { expectedOwner: 'ai-tutor', contributionId: name.toLowerCase() },
  );
}

/** Built-in specialist widgets shipped with the first-party tutor. */
export const FIRST_PARTY_LEARNING_WIDGETS: readonly LearningWidgetContribution[] = Object.freeze([
  firstPartyWidget(
    'Ordering',
    'ordering',
    'Learner arranges a bounded list of items into the requested order without dragging.',
    '<Ordering label="Order the steps"><Option id="load">Load the configuration</Option><Option id="connect">Open the connection</Option></Ordering>',
    ['selection.change'],
    'Ordering widget unavailable. List the items in the correct sequence in your answer, then submit.',
  ),
  firstPartyWidget(
    'Matching',
    'matching',
    'Learner pairs each prompt option with one target from a separate list.',
    '<Matching label="Match each term with its meaning"><Option id="cache">Cache</Option><Option id="queue">Queue</Option><Target id="cache-store">Stores recently used data</Target><Target id="queue-order">Processes items first in, first out</Target></Matching>',
    ['selection.change'],
    'Matching widget unavailable. Number each prompt and write the matching item beside it, then submit.',
  ),
  firstPartyWidget(
    'CodeTrace',
    'codeTrace',
    'Learner reads an inert code sample and answers with the traced execution order.',
    '<CodeTrace label="Trace the callback order">setTimeout(step, 0);\nconsole.log("start");</CodeTrace>',
    [],
    'Code trace widget unavailable. Read the code above and describe the execution order in your answer.',
  ),
]);
