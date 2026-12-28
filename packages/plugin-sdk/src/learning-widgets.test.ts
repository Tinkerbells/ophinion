import { describe, expect, test, vi } from 'vitest';
import {
  createLearningWidgetRegistry,
  isApprovedLearningWidgetEvent,
  LEARNING_WIDGET_UNAVAILABLE_FALLBACK,
  type LearningWidgetContribution,
  type LearningWidgetRendererProps,
} from './learning-widget-client.js';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  LEARNING_WIDGET_MAX_CONTRACTS,
  LEARNING_WIDGET_VERSION,
  learningWidgetReference,
  parseLearningWidgetReference,
  validateLearningWidgetContribution,
} from './learning-widgets.js';
import { PluginError } from './plugin-error.js';

function descriptor(
  owner = 'demo-plugin',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    owner,
    name: 'Ordering',
    version: 1,
    kind: 'ordering',
    description: 'Arrange the items.',
    example: '<Ordering><Option id="a">A</Option></Ordering>',
    events: ['selection.change'],
    fallback: 'List the items in order.',
    ...overrides,
  };
}

function expectPluginError(action: () => unknown, code: string): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PluginError);
  expect((caught as PluginError).code).toBe(code);
}

describe('learning widget descriptors', () => {
  test('first-party catalog exposes stable references and valid examples', () => {
    expect(FIRST_PARTY_LEARNING_WIDGETS.map(learningWidgetReference)).toEqual([
      'ai-tutor/Ordering@1',
      'ai-tutor/Matching@1',
      'ai-tutor/CodeTrace@1',
    ]);
    expect(FIRST_PARTY_LEARNING_WIDGETS.map((widget) => widget.kind)).toEqual([
      'ordering',
      'matching',
      'codeTrace',
    ]);
    expect(FIRST_PARTY_LEARNING_WIDGETS[0]?.events).toEqual(['selection.change']);
    expect(FIRST_PARTY_LEARNING_WIDGETS[1]?.events).toEqual(['selection.change']);
    expect(FIRST_PARTY_LEARNING_WIDGETS[2]?.events).toEqual([]);
    expect(LEARNING_WIDGET_VERSION).toBe(1);
    expect(LEARNING_WIDGET_MAX_CONTRACTS).toBe(32);

    const matching = FIRST_PARTY_LEARNING_WIDGETS[1]!;
    const options = matching.example.match(/<Option\b/g) ?? [];
    const targets = matching.example.match(/<Target\b/g) ?? [];
    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(targets.length).toBeGreaterThanOrEqual(2);
    expect(matching.example.lastIndexOf('<Option')).toBeLessThan(
      matching.example.indexOf('<Target'),
    );
  });

  test('formats and parses widget references', () => {
    const reference = learningWidgetReference({ owner: 'ai-tutor', name: 'Ordering', version: 1 });
    expect(reference).toBe('ai-tutor/Ordering@1');
    expect(parseLearningWidgetReference(reference)).toEqual({
      owner: 'ai-tutor',
      name: 'Ordering',
      version: 1,
    });
    expect(parseLearningWidgetReference('ai-tutor/Ordering@2')?.version).toBe(2);
    for (const invalid of [
      '',
      'ai-tutor',
      'ai-tutor/Ordering',
      'ai-tutor/Ordering@0',
      'Bad/Name@1',
    ]) {
      expect(parseLearningWidgetReference(invalid), invalid).toBeUndefined();
    }
  });

  test('validates bounded plain descriptors and freezes the result', () => {
    const normalized = validateLearningWidgetContribution(descriptor(), {
      expectedOwner: 'demo-plugin',
      contributionId: 'ordering',
    });
    expect(Object.isFrozen(normalized)).toBe(true);
    expect(Object.isFrozen(normalized.events)).toBe(true);

    expectPluginError(
      () => validateLearningWidgetContribution(descriptor('demo-plugin', { name: 'Markdown' })),
      'invalid_identifier',
    );
    expectPluginError(
      () => validateLearningWidgetContribution(descriptor('core')),
      'invalid_identifier',
    );
    expectPluginError(
      () =>
        validateLearningWidgetContribution(descriptor('other-plugin'), {
          expectedOwner: 'demo-plugin',
        }),
      'invalid_identifier',
    );
    expectPluginError(
      () => validateLearningWidgetContribution(descriptor(), { contributionId: 'wrong' }),
      'invalid_identifier',
    );
    expectPluginError(
      () => validateLearningWidgetContribution(descriptor('demo-plugin', { version: 2 })),
      'incompatible_version',
    );
    expectPluginError(
      () => validateLearningWidgetContribution(descriptor('demo-plugin', { events: ['submit'] })),
      'invalid_entry',
    );
    expectPluginError(
      () =>
        validateLearningWidgetContribution(
          descriptor('demo-plugin', { kind: 'codeTrace', events: ['selection.change'] }),
        ),
      'invalid_entry',
    );
    expectPluginError(
      () =>
        validateLearningWidgetContribution({
          ...descriptor(),
          onSelect: () => undefined,
        }),
      'invalid_entry',
    );
    expectPluginError(
      () =>
        validateLearningWidgetContribution(
          descriptor('demo-plugin', { example: 'x'.repeat(4097) }),
        ),
      'invalid_entry',
    );
  });
});

describe('native learning widget registry', () => {
  function renderer(props: LearningWidgetRendererProps): number {
    return props.selection.length;
  }

  test('registers a real renderer and resolves it by exact reference', () => {
    const registry = createLearningWidgetRegistry();
    const contribution = validateLearningWidgetContribution(descriptor());
    const dispose = registry.register(contribution, renderer);

    expect(registry.size).toBe(1);
    expect(registry.get('demo-plugin/Ordering@1')?.component).toBe(renderer);
    expect(registry.entries()).toHaveLength(1);
    const resolution = registry.resolve('demo-plugin/Ordering@1');
    expect(resolution.available).toBe(true);
    if (resolution.available) expect(resolution.entry.component).toBe(renderer);

    const selectionEvent = {
      type: 'selection.change',
      selection: ['a', 'b'],
    } as const;
    expect(isApprovedLearningWidgetEvent(contribution, selectionEvent)).toBe(true);
    expect(isApprovedLearningWidgetEvent(FIRST_PARTY_LEARNING_WIDGETS[2]!, selectionEvent)).toBe(
      false,
    );

    dispose();
    expect(registry.size).toBe(0);
  });

  test('rejects duplicate identity without replacing and keeps stale disposal inert', () => {
    const registry = createLearningWidgetRegistry();
    const contribution = validateLearningWidgetContribution(descriptor());
    const disposeFirst = registry.register(contribution, renderer);
    const replacement = (props: LearningWidgetRendererProps): number => props.selection.length;

    expectPluginError(() => registry.register(contribution, replacement), 'duplicate_contribution');
    expect(registry.get('demo-plugin/Ordering@1')?.component).toBe(renderer);

    disposeFirst();
    registry.register(contribution, replacement);
    disposeFirst();
    expect(registry.get('demo-plugin/Ordering@1')?.component).toBe(replacement);
  });

  test('returns readable fallback for missing and incompatible revisions', () => {
    const registry = createLearningWidgetRegistry();
    expect(registry.resolve('ai-tutor/Ordering@1').available).toBe(false);
    expect(registry.resolve('ai-tutor/Ordering@1')).toMatchObject({
      available: false,
      reason: 'unavailable',
      fallback: FIRST_PARTY_LEARNING_WIDGETS[0]?.fallback,
    });
    expect(registry.resolve('ai-tutor/Ordering@1', { fallback: 'Readable prompt' })).toEqual({
      available: false,
      reason: 'unavailable',
      fallback: 'Readable prompt',
    });
    expect(registry.resolve('ai-tutor/Ordering@2')).toEqual({
      available: false,
      reason: 'incompatible',
      fallback: LEARNING_WIDGET_UNAVAILABLE_FALLBACK,
    });

    const ordering = FIRST_PARTY_LEARNING_WIDGETS[0]!;
    registry.register(ordering, renderer);
    const incompatible = registry.resolve('ai-tutor/Ordering@2');
    expect(incompatible.available).toBe(false);
    expect(incompatible).toMatchObject({ available: false, reason: 'incompatible' });
    expectPluginError(
      () =>
        registry.register(
          {
            ...ordering,
            version: 2,
          } as unknown as LearningWidgetContribution,
          renderer,
        ),
      'incompatible_version',
    );
  });

  test('rejects reserved names, callbacks and non-component renderers', () => {
    const registry = createLearningWidgetRegistry();
    const reserved = {
      ...FIRST_PARTY_LEARNING_WIDGETS[0]!,
      name: 'Markdown',
    } as LearningWidgetContribution;
    expectPluginError(() => registry.register(reserved, renderer), 'invalid_identifier');
    expectPluginError(
      () =>
        registry.register(
          { ...descriptor(), onEvent: () => undefined } as unknown as LearningWidgetContribution,
          renderer,
        ),
      'invalid_entry',
    );
    expectPluginError(
      () => registry.register(validateLearningWidgetContribution(descriptor()), null as never),
      'invalid_entry',
    );
  });

  test('notifies observers and disposes on signal abort', () => {
    const registry = createLearningWidgetRegistry();
    const listener = vi.fn();
    const unsubscribe = registry.subscribe(listener);
    const controller = new AbortController();
    registry.register(validateLearningWidgetContribution(descriptor()), renderer, {
      signal: controller.signal,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    controller.abort();
    expect(registry.size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    registry.clear();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
