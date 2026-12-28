// Bounded, read-only discovery of currently active specialist learning widgets. Discovery is
// scoped to client-supported ids and never grants access, installs code or exposes the catalog.

import {
  learningWidgetReference,
  type LearningWidgetContribution,
  type LearningWidgetKind,
} from '@ophinion/plugin-host';
import {
  LEARNING_BLOCK_LABEL_MAX_LENGTH,
  LEARNING_BLOCK_OPTIONS_MAX,
  LEARNING_BLOCK_OPTIONS_MIN,
  LEARNING_BLOCK_TEXT_MAX_LENGTH,
  LEARNING_DOCUMENT_MAX_BYTES,
  LEARNING_OPTION_LABEL_MAX_LENGTH,
  LEARNING_WIDGET_ID_MAX_LENGTH,
} from '@ophinion/protocol/llm';

export const UI_DISCOVERY_MAX_RESULTS = 5;
export const UI_SEARCH_QUERY_MAX_LENGTH = 128;
export const UI_DESCRIBE_ID_MAX_LENGTH = LEARNING_WIDGET_ID_MAX_LENGTH;
export const UI_SEARCH_DESCRIPTION_MAX_LENGTH = 240;
export const UI_DESCRIBE_DESCRIPTION_MAX_LENGTH = 1024;
export const UI_DESCRIBE_EXAMPLE_MAX_LENGTH = 2048;
export const UI_DESCRIBE_FALLBACK_MAX_LENGTH = 512;
export const UI_DESCRIBE_MAX_EVENTS = 8;
export const UI_DESCRIBE_EVENT_MAX_LENGTH = 64;

const OWNER_PATTERN = /^[a-z][a-z0-9-]*$/;
const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
const WIDGET_KINDS: readonly LearningWidgetKind[] = ['ordering', 'matching', 'codeTrace'];

export interface LearningWidgetSummary {
  id: string;
  owner: string;
  name: string;
  version: 1;
  kind: LearningWidgetKind;
  description: string;
}

export interface LearningWidgetInputSchema {
  element: string;
  attributes: { name: string; required: boolean; value: string; syntax: string }[];
  children: string;
  options: { min: number; max: number } | null;
  targets: { min: number; max: number; cardinality: string } | null;
  limits: {
    labelMaxLength: number;
    optionLabelMaxLength: number;
    textMaxLength: number;
    documentMaxBytes: number;
  };
  constraints: string[];
}

export interface LearningWidgetDescription extends LearningWidgetSummary {
  example: string;
  events: string[];
  fallback: string;
  schema: LearningWidgetInputSchema;
}

export interface LearningWidgetSearchResult {
  matches: LearningWidgetSummary[];
  truncated: boolean;
}

export type DiscoveryInputResult<T> = { ok: true; value: T } | { ok: false; message: string };

function clip(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 1) return '';
  let prefix = value.slice(0, maxLength - 1);
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
  return `${prefix}…`;
}

function boundText(value: string, maxLength: number, redact: (text: string) => string): string {
  return clip(redact(value).trim(), maxLength);
}

function isValidLearningWidget(contribution: LearningWidgetContribution): boolean {
  if (typeof contribution !== 'object' || contribution === null) return false;
  if (contribution.version !== 1) return false;
  if (typeof contribution.owner !== 'string' || !OWNER_PATTERN.test(contribution.owner)) {
    return false;
  }
  if (typeof contribution.name !== 'string' || !NAME_PATTERN.test(contribution.name)) {
    return false;
  }
  if (!WIDGET_KINDS.includes(contribution.kind)) return false;
  if (typeof contribution.description !== 'string') return false;
  if (typeof contribution.example !== 'string') return false;
  if (typeof contribution.fallback !== 'string') return false;
  if (!Array.isArray(contribution.events)) return false;
  return contribution.events.every((event) => typeof event === 'string');
}

/** Intersects active contributions with the exact widget ids a client declared supported. */
export function visibleLearningWidgets(
  supportedIds: readonly string[] | undefined,
  contributions: readonly LearningWidgetContribution[],
): LearningWidgetContribution[] {
  if (!Array.isArray(supportedIds) || supportedIds.length === 0) return [];
  const supported = new Set(supportedIds.filter((id): id is string => typeof id === 'string'));
  const seen = new Set<string>();
  const visible: LearningWidgetContribution[] = [];
  for (const contribution of contributions) {
    if (!isValidLearningWidget(contribution)) continue;
    const id = learningWidgetReference(contribution);
    if (!supported.has(id) || seen.has(id)) continue;
    seen.add(id);
    visible.push(contribution);
  }
  return visible;
}

function widgetSummary(
  contribution: LearningWidgetContribution,
  redact: (text: string) => string,
  descriptionMaxLength: number,
): LearningWidgetSummary {
  return {
    id: learningWidgetReference(contribution),
    owner: contribution.owner,
    name: contribution.name,
    version: 1,
    kind: contribution.kind,
    description: boundText(contribution.description, descriptionMaxLength, redact),
  };
}

const WIDGET_LIMITS: LearningWidgetInputSchema['limits'] = {
  labelMaxLength: LEARNING_BLOCK_LABEL_MAX_LENGTH,
  optionLabelMaxLength: LEARNING_OPTION_LABEL_MAX_LENGTH,
  textMaxLength: LEARNING_BLOCK_TEXT_MAX_LENGTH,
  documentMaxBytes: LEARNING_DOCUMENT_MAX_BYTES,
};

const WIDGET_ELEMENTS: Record<LearningWidgetKind, string> = {
  ordering: 'Ordering',
  matching: 'Matching',
  codeTrace: 'CodeTrace',
};

function widgetInputSchema(widget: LearningWidgetContribution): LearningWidgetInputSchema {
  const element = WIDGET_ELEMENTS[widget.kind];
  const id = learningWidgetReference(widget);
  const widgetSyntax = `widget="${id}"`;
  const namedRegistration = widget.name !== element;
  const attributes = [
    { name: 'label', required: false, value: 'quoted literal string', syntax: 'label="text"' },
    {
      name: 'widget',
      required: namedRegistration,
      value: id,
      syntax: widgetSyntax,
    },
  ];
  const widgetConstraint = namedRegistration
    ? `Use <${element} ${widgetSyntax}> for this named registration.`
    : `Optionally select it explicitly with ${widgetSyntax}; omit the widget attribute for the standard ${element} registration.`;
  const options = { min: LEARNING_BLOCK_OPTIONS_MIN, max: LEARNING_BLOCK_OPTIONS_MAX };
  if (widget.kind === 'ordering') {
    return {
      element,
      attributes,
      children: '2-8 <Option id="local">label</Option> elements and no other children',
      options,
      targets: null,
      limits: WIDGET_LIMITS,
      constraints: [
        widgetConstraint,
        'Each Option requires a quoted unique local id and a distinct literal label.',
        'Use 2 to 8 Option elements; Target elements are not allowed.',
        'Submit must follow the response group inside Exercise.',
      ],
    };
  }
  if (widget.kind === 'matching') {
    return {
      element,
      attributes,
      children:
        '2-8 <Option id="local">label</Option> elements followed by the same number of <Target id="local">label</Target> elements',
      options,
      targets: { ...options, cardinality: 'equal to Option count' },
      limits: WIDGET_LIMITS,
      constraints: [
        widgetConstraint,
        'Options and Targets each require quoted unique local ids and distinct labels.',
        'Target count must equal Option count, between 2 and 8.',
        'Submit must follow the response group inside Exercise.',
      ],
    };
  }
  return {
    element,
    attributes,
    children: 'literal inert code body only; no child elements',
    options: null,
    targets: null,
    limits: WIDGET_LIMITS,
    constraints: [
      widgetConstraint,
      'No attributes other than the optional quoted label and widget selector.',
      'CodeTrace text is literal inert code, not Markdown, and is never executed.',
      'Pair CodeTrace with a response group and Submit inside Exercise.',
    ],
  };
}

function boundedEvents(events: readonly string[], redact: (text: string) => string): string[] {
  const bounded: string[] = [];
  for (const event of events) {
    if (bounded.length >= UI_DESCRIBE_MAX_EVENTS) break;
    if (typeof event !== 'string' || event.trim().length === 0) continue;
    bounded.push(clip(redact(event).trim(), UI_DESCRIBE_EVENT_MAX_LENGTH));
  }
  return bounded;
}

/** Searches only the supplied visible widgets and returns at most five bounded summaries. */
export function searchLearningWidgets(input: {
  widgets: readonly LearningWidgetContribution[];
  query: string;
  redact: (text: string) => string;
}): LearningWidgetSearchResult {
  const normalized = input.query.trim().toLowerCase();
  const tokens = normalized.split(/\s+/u).filter((token) => token.length > 0);
  if (tokens.length === 0) return { matches: [], truncated: false };
  const ranked: { summary: LearningWidgetSummary; rank: number }[] = [];
  for (const widget of input.widgets) {
    if (!isValidLearningWidget(widget)) continue;
    const id = learningWidgetReference(widget);
    const haystack = `${id} ${widget.kind} ${widget.description} ${widget.example}`.toLowerCase();
    if (!tokens.every((token) => haystack.includes(token))) continue;
    let rank = 3;
    const idLower = id.toLowerCase();
    const nameLower = widget.name.toLowerCase();
    const kindLower = widget.kind.toLowerCase();
    if (idLower === normalized || nameLower === normalized || kindLower === normalized) {
      rank = 0;
    } else if (
      idLower.includes(normalized) ||
      nameLower.includes(normalized) ||
      kindLower.includes(normalized)
    ) {
      rank = 1;
    }
    ranked.push({
      summary: widgetSummary(widget, input.redact, UI_SEARCH_DESCRIPTION_MAX_LENGTH),
      rank,
    });
  }
  ranked.sort(
    (left, right) => left.rank - right.rank || left.summary.id.localeCompare(right.summary.id),
  );
  return {
    matches: ranked.slice(0, UI_DISCOVERY_MAX_RESULTS).map((entry) => entry.summary),
    truncated: ranked.length > UI_DISCOVERY_MAX_RESULTS,
  };
}

/** Describes one currently visible widget without exposing any other catalog entry. */
export function describeLearningWidget(input: {
  widgets: readonly LearningWidgetContribution[];
  id: string;
  redact: (text: string) => string;
}): LearningWidgetDescription | undefined {
  const widget = input.widgets.find(
    (entry) => isValidLearningWidget(entry) && learningWidgetReference(entry) === input.id,
  );
  if (widget === undefined) return undefined;
  return {
    ...widgetSummary(widget, input.redact, UI_DESCRIBE_DESCRIPTION_MAX_LENGTH),
    example: boundText(widget.example, UI_DESCRIBE_EXAMPLE_MAX_LENGTH, input.redact),
    events: boundedEvents(widget.events, input.redact),
    fallback: boundText(widget.fallback, UI_DESCRIBE_FALLBACK_MAX_LENGTH, input.redact),
    schema: widgetInputSchema(widget),
  };
}

function singleKeyObject(input: unknown, key: string): Record<string, unknown> | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== key) return undefined;
  return record;
}

export function parseUiSearchInput(input: unknown): DiscoveryInputResult<{ query: string }> {
  const record = singleKeyObject(input, 'query');
  if (record === undefined) return { ok: false, message: 'Expected an object with only query.' };
  const query = record.query;
  if (typeof query !== 'string') return { ok: false, message: 'query must be a string.' };
  if (query.length > UI_SEARCH_QUERY_MAX_LENGTH) {
    return { ok: false, message: 'query is too long.' };
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) return { ok: false, message: 'query must not be blank.' };
  return { ok: true, value: { query: trimmed } };
}

export function parseUiDescribeInput(input: unknown): DiscoveryInputResult<{ id: string }> {
  const record = singleKeyObject(input, 'id');
  if (record === undefined) return { ok: false, message: 'Expected an object with only id.' };
  const id = record.id;
  if (typeof id !== 'string') return { ok: false, message: 'id must be a string.' };
  if (id.length > UI_DESCRIBE_ID_MAX_LENGTH) return { ok: false, message: 'id is too long.' };
  const trimmed = id.trim();
  if (trimmed.length === 0) return { ok: false, message: 'id must not be blank.' };
  return { ok: true, value: { id: trimmed } };
}
