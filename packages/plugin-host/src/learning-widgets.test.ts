import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  LEARNING_WIDGET_MAX_CONTRACTS,
  learningWidgetReference,
  PluginError,
  type LearningWidgetContribution,
} from '@ophinion/plugin-sdk';
import type { PluginServerContext } from '@ophinion/plugin-sdk/server';
import {
  learningWidgetPoint,
  learningWidgets,
  PluginHost,
  type PluginHostOptions,
} from './index.js';

let root: string;
let host: PluginHost;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ophinion-learning-widgets-'));
  const options: PluginHostOptions = {
    hostVersion: '1.0.0',
    dataRoot: join(root, 'data'),
  };
  host = new PluginHost(options);
});

afterEach(async () => {
  await host.close();
  await rm(root, { recursive: true, force: true });
});

function manifest(id: string) {
  return {
    id,
    version: '1.0.0',
    requirements: { ophinion: '*' },
    capabilities: [],
    entries: { server: 'server.js' },
  };
}

function descriptor(
  owner: string,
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

async function enableContributor(id: string, contribute: (context: PluginServerContext) => void) {
  await host.installBuiltin(manifest(id), {
    activate: (context) => {
      contribute(context);
    },
  });
  return host.enable(id);
}

describe('learning widget host contracts', () => {
  test('registers first-party descriptors and removes them on disable', async () => {
    const result = await enableContributor('ai-tutor', (context) => {
      for (const widget of FIRST_PARTY_LEARNING_WIDGETS) {
        context.contribute(learningWidgetPoint, widget.name.toLowerCase(), widget);
      }
    });

    expect(result.status).toBe('ready');
    const widgets = learningWidgets(host);
    expect(widgets).toEqual(FIRST_PARTY_LEARNING_WIDGETS);
    expect(
      widgets.find((widget) => learningWidgetReference(widget) === 'ai-tutor/Ordering@1')?.events,
    ).toEqual(['selection.change']);
    expect(
      widgets.find((widget) => learningWidgetReference(widget) === 'ai-tutor/CodeTrace@1')?.events,
    ).toEqual([]);
    expect(Object.isFrozen(widgets)).toBe(true);
    expect(Object.isFrozen(widgets[0])).toBe(true);
    expect(Object.isFrozen(widgets[0]?.events)).toBe(true);

    await host.disable('ai-tutor');
    expect(learningWidgets(host)).toEqual([]);

    await host.enable('ai-tutor');
    expect(learningWidgets(host)).toEqual(FIRST_PARTY_LEARNING_WIDGETS);
  });

  test('rejects owner collisions without touching the existing contribution', async () => {
    const ordering = FIRST_PARTY_LEARNING_WIDGETS[0]!;
    await enableContributor('ai-tutor', (context) => {
      context.contribute(learningWidgetPoint, 'ordering', ordering);
    });
    const before = learningWidgets(host);

    let errorCode: string | undefined;
    const result = await enableContributor('other-plugin', (context) => {
      try {
        context.contribute(
          learningWidgetPoint,
          'ordering',
          descriptor('ai-tutor') as unknown as LearningWidgetContribution,
        );
      } catch (error) {
        if (error instanceof PluginError) errorCode = error.code;
      }
    });

    expect(result.status).toBe('ready');
    expect(errorCode).toBe('invalid_identifier');
    expect(learningWidgets(host)).toEqual(before);
  });

  test('rejects reserved names, unapproved events, callbacks and invalid shapes', async () => {
    let getterCalls = 0;
    const getterDescriptor = descriptor('getter');
    Object.defineProperty(getterDescriptor, 'description', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return 'should not run';
      },
    });
    const cases: Array<{
      id: string;
      value: unknown;
      contributionId?: string;
      code: string;
    }> = [
      {
        id: 'reserved',
        value: descriptor('reserved', { name: 'Markdown' }),
        code: 'invalid_identifier',
      },
      {
        id: 'reserved-action',
        value: descriptor('reserved-action', { name: 'Submit' }),
        code: 'invalid_identifier',
      },
      {
        id: 'bad-event',
        value: descriptor('bad-event', { events: ['submit'] }),
        code: 'invalid_entry',
      },
      {
        id: 'static-events',
        value: descriptor('static-events', {
          kind: 'codeTrace',
          events: ['selection.change'],
        }),
        code: 'invalid_entry',
      },
      {
        id: 'callback',
        value: { ...descriptor('callback'), render: () => 'x' },
        code: 'invalid_entry',
      },
      { id: 'getter', value: getterDescriptor, code: 'invalid_entry' },
      {
        id: 'oversized',
        value: descriptor('oversized', { description: 'x'.repeat(1025) }),
        code: 'invalid_entry',
      },
      {
        id: 'no-fallback',
        value: descriptor('no-fallback', { fallback: '   ' }),
        code: 'invalid_entry',
      },
      {
        id: 'bad-id',
        value: descriptor('bad-id'),
        contributionId: 'wrong',
        code: 'invalid_identifier',
      },
      {
        id: 'version-two',
        value: descriptor('version-two', { version: 2 }),
        code: 'incompatible_version',
      },
    ];

    for (const testCase of cases) {
      let errorCode: string | undefined;
      const result = await enableContributor(testCase.id, (context) => {
        try {
          context.contribute(
            learningWidgetPoint,
            testCase.contributionId ?? 'ordering',
            testCase.value,
          );
        } catch (error) {
          if (error instanceof PluginError) errorCode = error.code;
        }
      });
      expect(result.status, testCase.id).toBe('ready');
      expect(errorCode, testCase.id).toBe(testCase.code);
    }
    expect(getterCalls).toBe(0);
    expect(learningWidgets(host)).toEqual([]);
  });

  test('keeps an existing widget when the same plugin repeats its identity', async () => {
    let duplicateCode: string | undefined;
    const result = await enableContributor('single-plugin', (context) => {
      const widget = descriptor('single-plugin') as unknown as LearningWidgetContribution;
      context.contribute(learningWidgetPoint, 'ordering', widget);
      try {
        context.contribute(learningWidgetPoint, 'ordering', widget);
      } catch (error) {
        if (error instanceof PluginError) duplicateCode = error.code;
      }
    });

    expect(result.status).toBe('ready');
    expect(duplicateCode).toBe('duplicate_contribution');
    expect(learningWidgets(host)).toHaveLength(1);
  });

  test('caps compatible contracts at 32', async () => {
    await enableContributor('many', (context) => {
      for (let index = 0; index < LEARNING_WIDGET_MAX_CONTRACTS + 5; index += 1) {
        context.contribute(
          learningWidgetPoint,
          `widget${index}`,
          descriptor('many', { name: `Widget${index}` }) as unknown as LearningWidgetContribution,
        );
      }
    });

    const widgets = learningWidgets(host);
    expect(widgets).toHaveLength(LEARNING_WIDGET_MAX_CONTRACTS);
    expect(widgets[0]?.name).toBe('Widget0');
    expect(widgets.at(-1)?.name).toBe(`Widget${LEARNING_WIDGET_MAX_CONTRACTS - 1}`);
  });
});
