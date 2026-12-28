import { expect, test } from 'vitest';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  type LearningWidgetContribution,
} from '@ophinion/plugin-host';
import {
  describeLearningWidget,
  parseUiDescribeInput,
  parseUiSearchInput,
  searchLearningWidgets,
  UI_DISCOVERY_MAX_RESULTS,
  UI_DESCRIBE_DESCRIPTION_MAX_LENGTH,
  UI_DESCRIBE_EVENT_MAX_LENGTH,
  UI_DESCRIBE_EXAMPLE_MAX_LENGTH,
  UI_DESCRIBE_FALLBACK_MAX_LENGTH,
  UI_DESCRIBE_MAX_EVENTS,
  UI_SEARCH_DESCRIPTION_MAX_LENGTH,
  UI_SEARCH_QUERY_MAX_LENGTH,
  visibleLearningWidgets,
} from './tutor-widget-discovery.js';

const SECRET = 'private-plugin-secret';
const redact = (text: string): string => text.split(SECRET).join('[redacted]');

function firstParty(): LearningWidgetContribution[] {
  return [...FIRST_PARTY_LEARNING_WIDGETS];
}

test('visible widgets are intersected with exact client-supported ids in deterministic order', () => {
  const visible = visibleLearningWidgets(
    ['ai-tutor/CodeTrace@1', 'ai-tutor/Ordering@1', 'ai-tutor/Ordering@1'],
    firstParty(),
  );
  expect(visible.map((widget) => `${widget.owner}/${widget.name}@${widget.version}`)).toEqual([
    'ai-tutor/Ordering@1',
    'ai-tutor/CodeTrace@1',
  ]);
  expect(visibleLearningWidgets(undefined, firstParty())).toEqual([]);
  expect(visibleLearningWidgets([], firstParty())).toEqual([]);
  expect(visibleLearningWidgets(['ai-tutor/Ordering@2'], firstParty())).toEqual([]);
  const hostile = {
    owner: 'ai-tutor',
    name: 'Ordering',
    version: 1,
    kind: 'not-a-widget',
    description: 'x',
    example: 'x',
    events: [],
    fallback: 'x',
  } as unknown as LearningWidgetContribution;
  expect(visibleLearningWidgets(['ai-tutor/Ordering@1'], [hostile])).toEqual([]);
});

test('search matches capability ids and text, returns bounded summaries and omits examples and contracts', () => {
  const result = searchLearningWidgets({
    widgets: firstParty(),
    query: 'ordering',
    redact,
  });
  expect(result.truncated).toBe(false);
  expect(result.matches).toHaveLength(1);
  expect(result.matches[0]).toMatchObject({
    id: 'ai-tutor/Ordering@1',
    owner: 'ai-tutor',
    name: 'Ordering',
    version: 1,
    kind: 'ordering',
  });
  expect(result.matches[0]).not.toHaveProperty('example');
  expect(result.matches[0]).not.toHaveProperty('schema');
  expect(result.matches[0]).not.toHaveProperty('events');
  expect(result.matches[0]).not.toHaveProperty('fallback');

  const byId = searchLearningWidgets({
    widgets: firstParty(),
    query: 'ai-tutor/Matching@1',
    redact,
  });
  expect(byId.matches.map((match) => match.id)).toEqual(['ai-tutor/Matching@1']);
  const byDescription = searchLearningWidgets({
    widgets: firstParty(),
    query: 'inert code',
    redact,
  });
  expect(byDescription.matches.map((match) => match.id)).toEqual(['ai-tutor/CodeTrace@1']);
  expect(
    searchLearningWidgets({ widgets: firstParty(), query: 'missing capability', redact }).matches,
  ).toEqual([]);
});

test('search and describe bound output, redact text and expose one selected input contract', () => {
  const oversized: LearningWidgetContribution = {
    owner: 'plugin-a',
    name: 'Ordering',
    version: 1,
    kind: 'ordering',
    description: `shared ${SECRET} ${'d'.repeat(5000)}`,
    example: `<Ordering>${SECRET}${'e'.repeat(5000)}</Ordering>`,
    events: Array.from({ length: 12 }, (_, index) => `event-${index}-${'x'.repeat(100)}`),
    fallback: `fallback ${SECRET} ${'f'.repeat(2000)}`,
  };
  const found = searchLearningWidgets({
    widgets: [oversized],
    query: 'shared',
    redact,
  });
  expect(found.matches).toHaveLength(1);
  expect(found.matches[0]!.description.length).toBeLessThanOrEqual(
    UI_SEARCH_DESCRIPTION_MAX_LENGTH,
  );
  expect(found.matches[0]!.description).not.toContain(SECRET);

  const described = describeLearningWidget({
    widgets: [oversized],
    id: 'plugin-a/Ordering@1',
    redact,
  });
  expect(described).toBeDefined();
  expect(described!.description.length).toBeLessThanOrEqual(UI_DESCRIBE_DESCRIPTION_MAX_LENGTH);
  expect(described!.example.length).toBeLessThanOrEqual(UI_DESCRIBE_EXAMPLE_MAX_LENGTH);
  expect(described!.fallback.length).toBeLessThanOrEqual(UI_DESCRIBE_FALLBACK_MAX_LENGTH);
  expect(described!.events).toHaveLength(UI_DESCRIBE_MAX_EVENTS);
  expect(described!.events.every((event) => event.length <= UI_DESCRIBE_EVENT_MAX_LENGTH)).toBe(
    true,
  );
  expect(JSON.stringify(described)).not.toContain(SECRET);
  expect(described!.schema).toMatchObject({
    element: 'Ordering',
    attributes: [
      { name: 'label', required: false, value: 'quoted literal string' },
      {
        name: 'widget',
        required: false,
        value: 'plugin-a/Ordering@1',
        syntax: 'widget="plugin-a/Ordering@1"',
      },
    ],
    options: { min: 2, max: 8 },
    targets: null,
    limits: {
      labelMaxLength: 4096,
      optionLabelMaxLength: 4096,
      textMaxLength: 4096,
      documentMaxBytes: 32768,
    },
  });
  expect(described!.schema.children).toContain('Option');
  expect(described!.schema.constraints.join(' ')).toContain('Target elements are not allowed');

  const matching = describeLearningWidget({
    widgets: firstParty(),
    id: 'ai-tutor/Matching@1',
    redact,
  });
  expect(matching?.schema).toMatchObject({
    element: 'Matching',
    children: expect.stringContaining('Target'),
    options: { min: 2, max: 8 },
    targets: { min: 2, max: 8, cardinality: 'equal to Option count' },
  });
  expect(matching?.schema.children).toContain('same number');
  expect(matching?.schema.constraints.join(' ')).toContain('Target count must equal Option count');

  const codeTrace = describeLearningWidget({
    widgets: firstParty(),
    id: 'ai-tutor/CodeTrace@1',
    redact,
  });
  expect(codeTrace?.schema).toMatchObject({
    element: 'CodeTrace',
    options: null,
    targets: null,
  });
  expect(codeTrace?.schema.constraints.join(' ')).toContain('never executed');

  const unrelated = JSON.stringify(described);
  expect(unrelated).not.toContain('Matching');
  expect(unrelated).not.toContain('CodeTrace');
  expect(
    describeLearningWidget({ widgets: firstParty(), id: 'plugin-a/Ordering@1', redact }),
  ).toBeUndefined();

  const custom: LearningWidgetContribution = {
    owner: 'demo',
    name: 'Pairing',
    version: 1,
    kind: 'matching',
    description: 'Pair custom items.',
    example:
      '<Matching widget="demo/Pairing@1"><Option id="a">A</Option><Option id="b">B</Option><Target id="x">X</Target><Target id="y">Y</Target></Matching>',
    events: ['selection.change'],
    fallback: 'Write pairs manually.',
  };
  const customSchema = describeLearningWidget({
    widgets: [custom],
    id: 'demo/Pairing@1',
    redact,
  })?.schema;
  expect(customSchema).toMatchObject({
    element: 'Matching',
    attributes: [
      { name: 'label', required: false },
      {
        name: 'widget',
        required: true,
        value: 'demo/Pairing@1',
        syntax: 'widget="demo/Pairing@1"',
      },
    ],
    targets: { min: 2, max: 8, cardinality: 'equal to Option count' },
  });
  expect(customSchema?.constraints.join(' ')).toContain('<Matching widget="demo/Pairing@1">');
  expect(customSchema?.children).toContain('Target');
});

test('search caps results at five and reports truncation', () => {
  const widgets = Array.from({ length: 7 }, (_, index): LearningWidgetContribution => ({
    owner: 'plugin-a',
    name: `Widget${index}`,
    version: 1,
    kind: 'ordering',
    description: `shared capability ${index}`,
    example: `<Ordering><Option id="a">A</Option><Option id="b">B</Option></Ordering>`,
    events: ['selection.change'],
    fallback: 'Manual fallback.',
  }));
  const result = searchLearningWidgets({ widgets, query: 'shared', redact });
  expect(result.matches).toHaveLength(UI_DISCOVERY_MAX_RESULTS);
  expect(result.truncated).toBe(true);
  expect(result.matches.map((match) => match.id)).toEqual([
    'plugin-a/Widget0@1',
    'plugin-a/Widget1@1',
    'plugin-a/Widget2@1',
    'plugin-a/Widget3@1',
    'plugin-a/Widget4@1',
  ]);
});

test('discovery argument parsers enforce exact keys and bounds', () => {
  expect(parseUiSearchInput({ query: ' ordering ' })).toEqual({
    ok: true,
    value: { query: 'ordering' },
  });
  expect(parseUiSearchInput({ query: 'x'.repeat(UI_SEARCH_QUERY_MAX_LENGTH + 1) }).ok).toBe(false);
  expect(parseUiSearchInput({ query: '   ' }).ok).toBe(false);
  expect(parseUiSearchInput({ query: 'a', extra: true }).ok).toBe(false);
  expect(parseUiSearchInput([]).ok).toBe(false);
  expect(parseUiDescribeInput({ id: 'ai-tutor/Ordering@1' })).toEqual({
    ok: true,
    value: { id: 'ai-tutor/Ordering@1' },
  });
  expect(parseUiDescribeInput({ id: '' }).ok).toBe(false);
  expect(parseUiDescribeInput({ id: 'x'.repeat(161) }).ok).toBe(false);
  expect(parseUiDescribeInput({ id: 'ai-tutor/Ordering@1', extra: true }).ok).toBe(false);
});
