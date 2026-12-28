import { expect, test } from 'vitest';
import { LearningDocumentSchema } from '@ophinion/protocol/llm';
import { parseLearningDocument, type LearningDocumentWidgetKind } from './learning-document.js';

const MESSAGE_ID = 'assistant-message-1';
const identity = (text: string): string => text;

function document(
  source: string,
  options: {
    messageId?: string;
    widgets?: readonly string[];
    redact?: (text: string) => string;
    widgetKinds?: ReadonlyMap<string, LearningDocumentWidgetKind>;
  } = {},
) {
  return parseLearningDocument(
    { version: 1, source },
    options.messageId ?? MESSAGE_ID,
    options.widgets ?? [],
    options.redact ?? identity,
    options.widgetKinds,
  );
}

function failure(run: () => unknown, options: { secret?: string; localId?: string } = {}): Error {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    const failure = error as Error;
    expect(failure.message.length).toBeGreaterThan(0);
    expect(failure.message.length).toBeLessThanOrEqual(512);
    if (options.secret !== undefined) expect(failure.message).not.toContain(options.secret);
    if (options.localId !== undefined) expect(failure.message).not.toContain(options.localId);
    return failure;
  }
  throw new Error('Expected the document parser to throw.');
}

function exercise(body: string): string {
  return `<Exercise>${body}</Exercise>`;
}

const choiceBody =
  '<Markdown>Which grows more slowly?</Markdown><Choice><Option id="linear-local">$n$</Option><Option id="log-local">$\\log n$</Option></Choice><Submit />';

function optionList(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `<Option id="o${index}">${index}</Option>`,
  ).join('');
}

test('normalizes a basic Choice document into ordered public blocks with opaque IDs', () => {
  const parsed = document(exercise(choiceBody));
  expect(parsed.version).toBe(1);
  expect(parsed.occurrenceId).toMatch(/^occ-[0-9a-f]{32}$/);
  expect(parsed.blocks.map((block) => block.kind)).toEqual(['markdown', 'choice', 'submit']);
  const markdown = parsed.blocks[0]!;
  expect(Object.keys(markdown).sort()).toEqual(['id', 'kind', 'text']);
  expect(markdown).toMatchObject({ kind: 'markdown', text: 'Which grows more slowly?' });
  const choice = parsed.blocks[1]!;
  expect(Object.keys(choice).sort()).toEqual(['id', 'kind', 'label', 'options']);
  expect(choice).toMatchObject({ kind: 'choice', label: 'Choose one' });
  if (choice.kind !== 'choice') throw new Error('Expected choice block.');
  expect(choice.options).toHaveLength(2);
  expect(choice.options.map((option) => option.label)).toEqual(['$n$', '$\\log n$']);
  for (const option of choice.options) expect(option.id).toMatch(/^opt-[0-9a-f]{32}$/);
  expect(Object.keys(choice.options[0]!).sort()).toEqual(['id', 'label']);
  expect(Object.keys(parsed.blocks[2]!).sort()).toEqual(['id', 'kind']);
  expect(parsed.blocks[2]).toMatchObject({ kind: 'submit' });
  const serialized = JSON.stringify(parsed);
  expect(serialized).not.toContain('linear-local');
  expect(serialized).not.toContain('log-local');
  expect(serialized).not.toContain(MESSAGE_ID);
  expect(LearningDocumentSchema.safeParse(parsed).success).toBe(true);
});

test('produces stable opaque IDs from message identity, path and order', () => {
  const first = document(exercise(choiceBody));
  const second = document(exercise(choiceBody));
  const otherMessage = document(exercise(choiceBody), { messageId: 'assistant-message-2' });
  const reordered = document(
    exercise(
      '<Markdown>Which grows more slowly?</Markdown><Choice><Option id="log-local">$\\log n$</Option><Option id="linear-local">$n$</Option></Choice><Submit />',
    ),
  );
  expect(second).toEqual(first);
  expect(otherMessage.occurrenceId).not.toBe(first.occurrenceId);
  expect(otherMessage.blocks[0]!.id).not.toBe(first.blocks[0]!.id);
  const firstChoice = first.blocks[1]!;
  const reorderedChoice = reordered.blocks[1]!;
  if (firstChoice.kind !== 'choice' || reorderedChoice.kind !== 'choice') {
    throw new Error('Expected choice blocks.');
  }
  expect(firstChoice.options.map((option) => option.label)).toEqual(['$n$', '$\\log n$']);
  expect(reorderedChoice.options.map((option) => option.label)).toEqual(['$\\log n$', '$n$']);
  expect(reorderedChoice.options[0]!.id).toBe(firstChoice.options[0]!.id);
});

test('rejects unsafe markup in option and group labels before any widget can render it', () => {
  for (const body of [
    '<Choice><Option id="one">[open](file:///private)</Option><Option id="two">Two</Option></Choice>',
    '<Input label="[read](javascript:alert)" />',
    '<Answer label="&#60;img src=x&#62;" />',
  ]) {
    expect(() => document(exercise(`<Markdown>Pick one.</Markdown>${body}<Submit />`))).toThrow(
      /Invalid learning document/,
    );
  }
});

test('supports Markdown, Example, actions and short or extended input groups', () => {
  const parsed = document(
    exercise(
      '<Markdown>Explain the term.</Markdown><Example>Worked example</Example><Hint /><Reveal/><Answer label="Your explanation" /><Submit></Submit><Continue />',
    ),
  );
  expect(parsed.blocks.map((block) => block.kind)).toEqual([
    'markdown',
    'example',
    'hint',
    'reveal',
    'answer',
    'submit',
    'continue',
  ]);
  expect(parsed.blocks[1]).toMatchObject({ kind: 'example', text: 'Worked example' });
  expect(parsed.blocks[4]).toMatchObject({ kind: 'answer', label: 'Your explanation' });

  const defaults = document(exercise('<Markdown>Short answer.</Markdown><Input /><Submit />'));
  expect(defaults.blocks[1]).toMatchObject({ kind: 'input', label: 'Short answer' });
});

test('accepts optional Example and multiple readable blocks while preserving order', () => {
  const withoutExample = document(exercise(choiceBody));
  expect(withoutExample.blocks.some((block) => block.kind === 'example')).toBe(false);
  const parsed = document(
    exercise(
      `<Markdown>First paragraph.</Markdown><Example>Example.</Example><Markdown>Second paragraph.</Markdown><MultiChoice label="Pick all"><Option id="a-local">A</Option><Option id="b-local">B</Option><Option id="c-local">C</Option></MultiChoice><Submit/>`,
    ),
  );
  expect(parsed.blocks.map((block) => block.kind)).toEqual([
    'markdown',
    'example',
    'markdown',
    'multiChoice',
    'submit',
  ]);
  expect(parsed.blocks[3]).toMatchObject({ kind: 'multiChoice', label: 'Pick all' });
  if (parsed.blocks[3]?.kind !== 'multiChoice') throw new Error('Expected multiChoice block.');
  expect(parsed.blocks[3].options.map((option) => option.label)).toEqual(['A', 'B', 'C']);
});

test('resolves specialist widgets by name, ignores other versions and rejects ambiguity', () => {
  const ordering = exercise(
    '<Markdown>Order these steps.</Markdown><Ordering label="Sort"><Option id="a-local">First</Option><Option id="b-local">Second</Option></Ordering><Submit />',
  );
  const parsed = document(ordering, {
    widgets: ['ai-tutor/Ordering@1', 'other/Ordering@2'],
  });
  expect(parsed.blocks[1]).toMatchObject({
    kind: 'ordering',
    label: 'Sort',
    widget: { owner: 'ai-tutor', name: 'Ordering', version: 1 },
  });
  expect(Object.keys(parsed.blocks[1]!).sort()).toEqual([
    'id',
    'kind',
    'label',
    'options',
    'widget',
  ]);
  failure(() => document(ordering));
  expect(
    failure(() =>
      document(ordering, { widgets: ['ai-tutor/Ordering@1', 'other-owner/Ordering@1'] }),
    ).message,
  ).toMatch(/ambiguous/);
  failure(() => document(ordering, { widgets: ['ai-tutor/Ordering@2'] }));

  const matching = exercise(
    '<Markdown>Match each term.</Markdown><Matching><Option id="left-a-local">Term A</Option><Option id="left-b-local">Term B</Option><Target id="right-a-local">Definition A</Target><Target id="right-b-local">Definition B</Target></Matching><Submit />',
  );
  const matched = document(matching, { widgets: ['ai-tutor/Matching@1'] });
  expect(matched.blocks[1]).toMatchObject({
    kind: 'matching',
    label: 'Match each item to a target',
    widget: { owner: 'ai-tutor', name: 'Matching', version: 1 },
  });
  if (matched.blocks[1]?.kind !== 'matching') throw new Error('Expected matching block.');
  expect(matched.blocks[1].options.map((option) => option.label)).toEqual(['Term A', 'Term B']);
  expect(matched.blocks[1].targets.map((target) => target.label)).toEqual([
    'Definition A',
    'Definition B',
  ]);
  for (const target of matched.blocks[1].targets) {
    expect(target.id).toMatch(/^tgt-[0-9a-f]{32}$/);
  }
  const matchedJson = JSON.stringify(matched);
  expect(matchedJson).not.toContain('left-a-local');
  expect(matchedJson).not.toContain('right-a-local');
  failure(() => document(matching));
  expect(
    failure(() =>
      document(matching, {
        widgets: ['ai-tutor/Matching@1', 'other-owner/Matching@1'],
      }),
    ).message,
  ).toMatch(/ambiguous/);

  const trace = exercise(
    '<Markdown>Trace the code.</Markdown><CodeTrace label="Callbacks">const order = [&#123;1&#125;]; if (a &#60; b) run();</CodeTrace><Answer /><Submit />',
  );
  const traced = document(trace, { widgets: ['ai-tutor/CodeTrace@1'] });
  expect(traced.blocks.map((block) => block.kind)).toEqual([
    'markdown',
    'codeTrace',
    'answer',
    'submit',
  ]);
  expect(traced.blocks[1]).toMatchObject({
    kind: 'codeTrace',
    label: 'Callbacks',
    text: 'const order = [{1}]; if (a < b) run();',
    widget: { owner: 'ai-tutor', name: 'CodeTrace', version: 1 },
  });
  expect(Object.keys(traced.blocks[1]!).sort()).toEqual(['id', 'kind', 'label', 'text', 'widget']);
  failure(() => document(trace));
  failure(() => document(trace, { widgets: ['ai-tutor/CodeTrace@2'] }));
  expect(
    failure(() => document(trace, { widgets: ['ai-tutor/CodeTrace@1', 'other-owner/CodeTrace@1'] }))
      .message,
  ).toMatch(/ambiguous/);
});

test('accepts explicit qualified widget references and verifies their registered kind', () => {
  const matching = exercise(
    '<Markdown>Pair these items.</Markdown><Matching widget="demo/Pairing@1"><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="t1-local">1</Target><Target id="t2-local">2</Target></Matching><Submit />',
  );
  const kinds: ReadonlyMap<string, LearningDocumentWidgetKind> = new Map([
    ['demo/Pairing@1', 'matching'],
  ]);
  const parsed = document(matching, {
    widgets: ['demo/Pairing@1'],
    widgetKinds: kinds,
  });
  expect(parsed.blocks[1]).toMatchObject({
    kind: 'matching',
    widget: { owner: 'demo', name: 'Pairing', version: 1 },
  });
  expect(
    failure(() =>
      document(matching, {
        widgets: ['demo/Pairing@1'],
        widgetKinds: new Map([['demo/Pairing@1', 'ordering']]),
      }),
    ).message,
  ).toMatch(/kind/);
  expect(
    failure(() =>
      document(matching, {
        widgets: ['demo/Pairing@1'],
        widgetKinds: new Map([['demo/Pairing@1', 'bogus' as never]]),
      }),
    ).message,
  ).toMatch(/kind/);
  failure(() => document(matching, { widgets: ['demo/Pairing@1'] }));
  failure(() => document(matching, { widgets: ['demo/Pairing@1'], widgetKinds: new Map() }));
  failure(() =>
    document(matching, {
      widgets: ['ai-tutor/Matching@1'],
      widgetKinds: kinds,
    }),
  );
  expect(
    failure(() =>
      document(
        exercise(
          '<Markdown>Order these.</Markdown><Ordering widget="demo/Pairing@1"><Option id="a-local">A</Option><Option id="b-local">B</Option></Ordering><Submit />',
        ),
        { widgets: ['demo/Pairing@1'], widgetKinds: kinds },
      ),
    ).message,
  ).toMatch(/kind/);
  failure(() =>
    document(
      exercise(
        '<Markdown>Pair these.</Markdown><Matching widget="not a widget"><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="t1-local">1</Target><Target id="t2-local">2</Target></Matching><Submit />',
      ),
      { widgets: ['demo/Pairing@1'], widgetKinds: kinds },
    ),
  );
  failure(() =>
    document(exercise('<Markdown>Q</Markdown><Input widget="demo/Pairing@1" /><Submit />'), {
      widgets: ['demo/Pairing@1'],
      widgetKinds: kinds,
    }),
  );
});

test('bare specialist tags verify kinds and explicit references disambiguate conflicts', () => {
  const ordering = exercise(
    '<Markdown>Order these.</Markdown><Ordering><Option id="a-local">A</Option><Option id="b-local">B</Option></Ordering><Submit />',
  );
  const bareCustom = document(ordering, {
    widgets: ['demo/Ordering@1'],
    widgetKinds: new Map([['demo/Ordering@1', 'ordering']]),
  });
  expect(bareCustom.blocks[1]).toMatchObject({
    kind: 'ordering',
    widget: { owner: 'demo', name: 'Ordering', version: 1 },
  });
  expect(
    failure(() =>
      document(ordering, {
        widgets: ['demo/Ordering@1'],
        widgetKinds: new Map([['demo/Ordering@1', 'matching']]),
      }),
    ).message,
  ).toMatch(/kind/);
  expect(
    failure(() =>
      document(ordering, {
        widgets: ['demo/Ordering@1'],
        widgetKinds: new Map(),
      }),
    ).message,
  ).toMatch(/kind/);

  const matching = exercise(
    '<Markdown>Pair these.</Markdown><Matching><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="t1-local">1</Target><Target id="t2-local">2</Target></Matching><Submit />',
  );
  const conflicts = ['ai-tutor/Matching@1', 'demo/Matching@1'];
  const kinds: ReadonlyMap<string, LearningDocumentWidgetKind> = new Map([
    ['ai-tutor/Matching@1', 'matching'],
    ['demo/Matching@1', 'matching'],
  ]);
  expect(
    failure(() => document(matching, { widgets: conflicts, widgetKinds: kinds })).message,
  ).toMatch(/ambiguous/);
  const explicit = document(
    exercise(
      '<Markdown>Pair these.</Markdown><Matching widget="demo/Matching@1"><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="t1-local">1</Target><Target id="t2-local">2</Target></Matching><Submit />',
    ),
    { widgets: conflicts, widgetKinds: kinds },
  );
  expect(explicit.blocks[1]).toMatchObject({
    kind: 'matching',
    widget: { owner: 'demo', name: 'Matching', version: 1 },
  });
  expect(
    failure(() =>
      document(
        exercise(
          '<Markdown>Pair these.</Markdown><Matching widget="demo/Matching@1"><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="t1-local">1</Target><Target id="t2-local">2</Target></Matching><Submit />',
        ),
        {
          widgets: conflicts,
          widgetKinds: new Map([
            ['ai-tutor/Matching@1', 'matching'],
            ['demo/Matching@1', 'ordering'],
          ]),
        },
      ),
    ).message,
  ).toMatch(/kind/);
  const explicitFirstParty = document(
    exercise(
      '<Markdown>Pair these.</Markdown><Matching widget="ai-tutor/Matching@1"><Option id="a-local">A</Option><Option id="b-local">B</Option><Target id="t1-local">1</Target><Target id="t2-local">2</Target></Matching><Submit />',
    ),
    { widgets: ['ai-tutor/Matching@1'] },
  );
  expect(explicitFirstParty.blocks[1]).toMatchObject({
    kind: 'matching',
    widget: { owner: 'ai-tutor', name: 'Matching', version: 1 },
  });
  failure(() =>
    document(
      exercise(
        '<Markdown>Order these.</Markdown><Ordering widget="ai-tutor/Matching@1"><Option id="a-local">A</Option><Option id="b-local">B</Option></Ordering><Submit />',
      ),
      { widgets: ['ai-tutor/Matching@1'] },
    ),
  );
});

test('decodes numeric entities for math, braces, angle brackets and literal ampersands', () => {
  const parsed = document(
    exercise(
      '<Markdown>Compute $\\frac&#123;1&#125;&#123;2&#125;$, Q&A, and 2 &#62; 1.</Markdown><Choice><Option id="a-local">$\\frac&#123;1&#125;&#123;2&#125;$</Option><Option id="b-local">$&#60; x$</Option></Choice><Submit />',
    ),
  );
  expect(parsed.blocks[0]).toMatchObject({
    kind: 'markdown',
    text: 'Compute $\\frac{1}{2}$, Q&A, and 2 > 1.',
  });
  if (parsed.blocks[1]?.kind !== 'choice') throw new Error('Expected choice block.');
  expect(parsed.blocks[1].options.map((option) => option.label)).toEqual([
    '$\\frac{1}{2}$',
    '$< x$',
  ]);
  expect(document(exercise(choiceBody)).blocks[0]).toMatchObject({
    text: 'Which grows more slowly?',
  });
});

test('allows https Markdown links and inert code but rejects executable markup and unsafe destinations', () => {
  const accepted = document(
    exercise(
      `<Markdown>See [notes](https://example.com/notes?q=1) and [ref][r].

\`\`\`html
&#60;script&#62;alert(1)&#60;/script&#62;
\`\`\`

Inline \`&#60;T&#62;\`.

[r]: https://example.com/reference</Markdown><Input /><Submit />`,
    ),
  );
  expect(accepted.blocks[0]).toMatchObject({ kind: 'markdown' });
  const badLinks = [
    '[bad](javascript:alert(1))',
    '![bad](data:text/html,boom)',
    '[bad](http://example.com)',
    '[bad](file:///etc/passwd)',
    '[bad](relative/path)',
    '[bad](&#106;avascript:alert(1))',
    '[bad]: javascript:alert(1)',
    '[bad](https://example.com "title"',
  ];
  for (const markdown of badLinks) {
    failure(() => document(exercise(`<Markdown>${markdown}</Markdown><Input /><Submit />`)));
  }
  for (const markup of [
    '&#60;script&#62;alert(1)&#60;/script&#62;',
    '&#60;img src=x onerror=alert(1)&#62;',
    '&#60;!-- hidden --&#62;',
    '&#60;/b&#62;',
  ]) {
    failure(() => document(exercise(`<Markdown>${markup}</Markdown><Input /><Submit />`)));
  }
});

test('rejects expressions, unknown attributes, unknown elements and misplaced elements', () => {
  failure(() => document(exercise('<Markdown>{value}</Markdown><Input /><Submit />')));
  failure(() => document(exercise('<Markdown>Compute {a + b}</Markdown><Input /><Submit />')));
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id={value}>A</Option><Option id="b">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() => document(exercise('<Markdown>Q</Markdown><Input onClick={() => 1} /><Submit />')));
  failure(() => document(exercise('<Markdown private="secret">Q</Markdown><Input /><Submit />')));
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice label="Pick"><Option id="a" correct="a">A</Option><Option id="b">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice style="color:red"><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(exercise('<Markdown>Q</Markdown><Solution>hidden</Solution><Input /><Submit />')),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Exercise><Markdown>Nested</Markdown></Exercise><Input /><Submit />',
      ),
    ),
  );
  failure(() =>
    document(exercise('<Markdown>Q</Markdown><Option id="a">Orphan</Option><Input /><Submit />')),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Target id="t">Wrong</Target><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() => document('<Question><Markdown>Q</Markdown><Input /><Submit /></Question>'));
  failure(() => document('<Exercise><Markdown>Q</Markdown><Input /><Submit /></Question>'));
});

test('rejects hidden grading fields and keeps the public projection free of private data', () => {
  const privateValue = 'HIDDEN-KEY-VALUE';
  const privateAttributes = [
    `correct="${privateValue}"`,
    `answer="${privateValue}"`,
    `solution="${privateValue}"`,
    `key="${privateValue}"`,
    `criteria="${privateValue}"`,
    `explanation="${privateValue}"`,
    `rubric="${privateValue}"`,
    'hidden="true"',
  ];
  for (const attribute of privateAttributes) {
    failure(
      () =>
        document(
          exercise(
            `<Markdown>Q</Markdown><Choice><Option id="a" ${attribute}>A</Option><Option id="b">B</Option></Choice><Submit />`,
          ),
        ),
      { secret: privateValue, localId: 'a-local' },
    );
  }
  const parsed = document(exercise(choiceBody));
  const serialized = JSON.stringify(parsed);
  for (const privateKey of [
    'correct',
    'answer',
    'solution',
    'criteria',
    'rubric',
    'linear-local',
    'log-local',
  ]) {
    expect(serialized).not.toContain(privateKey);
  }
});

test('rejects duplicate IDs, duplicate labels, duplicate attributes and conflicting counts', () => {
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id="a-local">A</Option><Option id="a-local">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Matching><Option id="dup-local">A</Option><Option id="b-local">B</Option><Target id="dup-local">T1</Target><Target id="t2-local">T2</Target></Matching><Submit />',
      ),
      { widgets: ['ai-tutor/Matching@1'] },
    ),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id="a" label="dup">A</Option><Option id="b">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id="a">Same</Option><Option id="b">Same</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id="a" id="b">A</Option><Option id="c">C</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Matching><Option id="a">A</Option><Option id="b">B</Option><Target id="t">T</Target></Matching><Submit />',
      ),
      { widgets: ['ai-tutor/Matching@1'] },
    ),
  );
});

test('enforces option counts and one Markdown block, one response group and one Submit', () => {
  for (const body of [
    '<Markdown>Q</Markdown><Choice><Option id="a">A</Option></Choice><Submit />',
    `<Markdown>Q</Markdown><Choice>${optionList(9)}</Choice><Submit />`,
    '<Markdown>Q</Markdown><Submit />',
    '<Markdown>Q</Markdown><Input /><Answer /><Submit />',
    '<Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit />',
    '<Example>Example</Example><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit />',
    '<Markdown>Q</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice>',
    '<Markdown>Q</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit /><Submit />',
    '<Markdown>Q</Markdown><Submit /><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice>',
  ]) {
    failure(() => document(exercise(body)));
  }
  const eight = document(
    exercise(`<Markdown>Q</Markdown><Choice>${optionList(8)}</Choice><Submit />`),
  );
  if (eight.blocks[1]?.kind !== 'choice') throw new Error('Expected choice block.');
  expect(eight.blocks[1].options).toHaveLength(8);
});

test('enforces document bytes, node count, depth, field lengths and controls', () => {
  failure(() =>
    document(exercise(`${' '.repeat(33_000)}<Markdown>Q</Markdown><Input /><Submit />`)),
  );
  const extraBlocks = (count: number) =>
    document(
      exercise(
        `<Markdown>Q</Markdown>${Array.from({ length: count }, () => '<Markdown>More</Markdown>').join('')}<Input /><Submit />`,
      ),
    );
  const atLimit = extraBlocks(60);
  expect(atLimit.blocks).toHaveLength(63);
  failure(() => extraBlocks(61));
  for (const duplicateAction of [
    '<Hint /><Hint />',
    '<Reveal /><Reveal />',
    '<Continue /><Continue />',
  ]) {
    failure(() =>
      document(exercise(`<Markdown>Q</Markdown>${duplicateAction}<Input /><Submit />`)),
    );
  }

  failure(() =>
    document(
      exercise('<A><B><C><D><E><F /></E></D></C></B></A><Markdown>Q</Markdown><Input /><Submit />'),
    ),
  );
  failure(() => document(exercise(`<Markdown>${'a'.repeat(4097)}</Markdown><Input /><Submit />`)));
  failure(() =>
    document(
      exercise(
        `<Markdown>Q</Markdown><Choice><Option id="a">${'b'.repeat(4097)}</Option><Option id="b">B</Option></Choice><Submit />`,
      ),
    ),
  );
  failure(() => document(exercise('<Markdown>Q</Markdown><Input label="  " /><Submit />')));
  failure(() =>
    document(exercise('<Markdown>Q</Markdown><Input label="line\nbreak" /><Submit />')),
  );
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id="a">   </Option><Option id="b">B</Option></Choice><Submit />',
      ),
    ),
  );
  failure(() =>
    document(exercise('<Markdown>Q</Markdown><Hint>not empty</Hint><Input /><Submit />')),
  );
  failure(() => document(exercise('<Markdown>Q</Markdown><Input>not empty</Input><Submit />')));
  failure(() => document(exercise('<Markdown>Q &#0; here</Markdown><Input /><Submit />')));
  failure(() =>
    document(
      exercise(
        '<Markdown>Q</Markdown><Choice><Option id="a">A</Option><Option id="b">B</Option></Choice><Submit />'.replace(
          '</Markdown>',
          '\u0001</Markdown>',
        ),
      ),
    ),
  );
});

test('redacts text and labels and rejects redactions that break bounds or blankness', () => {
  const redact = (text: string): string => text.split('SECRET').join('[redacted]');
  const parsed = document(
    exercise(
      '<Markdown>Explain SECRET briefly.</Markdown><Example>Use SECRET here.</Example><Choice><Option id="a-local">SECRET</Option><Option id="b-local">Public</Option></Choice><Submit />',
    ),
    { redact },
  );
  const serialized = JSON.stringify(parsed);
  expect(serialized).not.toContain('SECRET');
  expect(serialized).toContain('[redacted]');
  expect(parsed.blocks[0]).toMatchObject({
    kind: 'markdown',
    text: 'Explain [redacted] briefly.',
  });
  expect(parsed.blocks[1]).toMatchObject({ kind: 'example', text: 'Use [redacted] here.' });
  if (parsed.blocks[2]?.kind !== 'choice') throw new Error('Expected choice block.');
  expect(parsed.blocks[2].options.map((option) => option.label)).toEqual(['[redacted]', 'Public']);
  failure(() =>
    document(exercise(choiceBody), {
      redact: () => '',
    }),
  );
  failure(() =>
    document(exercise(choiceBody), {
      redact: () => 'x'.repeat(4097),
    }),
  );
});

test('validates the tool argument and message identity with bounded static errors', () => {
  failure(() => parseLearningDocument('plain source', MESSAGE_ID, [], identity));
  failure(() => parseLearningDocument({ version: 2, source: '' }, MESSAGE_ID, [], identity));
  failure(() =>
    parseLearningDocument({ version: 1, source: '', extra: true }, MESSAGE_ID, [], identity),
  );
  failure(() => parseLearningDocument({ version: 1, source: 42 }, MESSAGE_ID, [], identity));
  failure(() => parseLearningDocument({ version: 1, source: '' }, '', [], identity));
  failure(() => parseLearningDocument({ version: 1, source: '' }, MESSAGE_ID, [], null as never));
  const secret = 'TOP-SECRET-TOKEN';
  const error = failure(
    () =>
      document(
        exercise(
          `<Markdown>Q</Markdown><Choice><Option id="a-secret-local" correct="${secret}">A</Option><Option id="b">B</Option></Choice><Submit />`,
        ),
      ),
    { secret, localId: 'a-secret-local' },
  );
  expect(error.message).toContain('Invalid learning document:');
});
