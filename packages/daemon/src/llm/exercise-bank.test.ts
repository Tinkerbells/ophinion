import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { ExerciseDraft, ExercisePin, ExerciseSummary } from '@ophinion/protocol/llm';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { chatSessionsModule } from './chat-schema.js';
import { ExerciseBank, exerciseBankModule, type ExerciseBankOptions } from './exercise-bank.js';
import { EXERCISE_BANK_DOMAIN_CODES } from './exercise-bank-validation.js';

interface Harness {
  db: DaemonDatabase;
  bank: ExerciseBank;
  versions: Map<string, string>;
  eligible: Set<string>;
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function conceptView(conceptId: string): LearningConceptView {
  return {
    id: conceptId,
    title: conceptId,
    topic: 'general',
    prerequisites: [],
    mastery: 'unseen',
    masterySource: null,
    stage: 0,
    intervalDays: 0,
    dueAt: null,
    needsReexplanation: false,
    attemptCount: 0,
    lastAttemptAt: null,
    lastOutcome: null,
    unlocked: true,
    unmetPrerequisites: [],
  };
}

async function createHarness(options: { database?: DaemonDatabase } = {}): Promise<Harness> {
  const db =
    options.database ??
    (await openDaemonDatabase({ path: ':memory:', modules: [exerciseBankModule] }));
  if (options.database === undefined) {
    cleanups.push(() => db.close());
  }
  const versions = new Map([
    ['concept-a', 'v1'],
    ['concept-b', 'v1'],
  ]);
  const eligible = new Set(['concept-a', 'concept-b']);
  const learning: ExerciseBankOptions['learning'] = {
    studyConceptVersion: (conceptId) => versions.get(conceptId),
    conceptView: (conceptId) => (versions.has(conceptId) ? conceptView(conceptId) : null),
    studyEligible: (conceptId) => eligible.has(conceptId),
  };
  const bank = new ExerciseBank({
    database: db,
    learning,
    redactText: (text) => text.replaceAll('SECRET', '[redacted]'),
  });
  return { db, bank, versions, eligible };
}

async function createFileHarness(): Promise<{
  harness: Harness;
  reopen: () => Promise<Harness>;
}> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-exercise-bank-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'daemon.db');
  const open = async (): Promise<Harness> => {
    const db = await openDaemonDatabase({ path, modules: [exerciseBankModule] });
    cleanups.push(() => {
      if (!db.isClosed) db.close();
    });
    return createHarness({ database: db });
  };
  return { harness: await open(), reopen: open };
}

function baseDraft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept-a',
    mode: 'recall',
    format: 'answer',
    prompt: 'Why does a closure keep captured bindings?',
    reference: 'The function retains the lexical environment.',
    ...overrides,
  };
}

function choiceDraft(overrides: Partial<ExerciseDraft> = {}): ExerciseDraft {
  return {
    conceptId: 'concept-a',
    mode: 'recall',
    format: 'choice',
    prompt: 'Which option preserves the binding?',
    options: ['A closure', 'A promise', 'A timer'],
    key: [1],
    reference: 'A closure captures its lexical environment.',
    ...overrides,
  };
}

function saveOk(bank: ExerciseBank, operationId: string, draft: ExerciseDraft): ExerciseSummary {
  return bank.save(operationId, draft);
}

function expectDomainCode(action: () => unknown, domainCode: string): void {
  try {
    action();
  } catch (error) {
    expect(error).toMatchObject({ name: 'GatewayError', domainCode });
    return;
  }
  throw new Error(`Expected GatewayError with domainCode ${domainCode}`);
}

describe('ExerciseBank storage and projections', () => {
  test('manual save is approved, summary omits private fields, and preview round-trips', async () => {
    const { bank } = await createHarness();
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);
    const saved = bank.save('op-1', choiceDraft({ hint: 'Think lexical scope.' }));
    expect(saved).toMatchObject({
      questionRevision: 1,
      conceptId: 'concept-a',
      mode: 'recall',
      format: 'choice',
      origin: 'manual',
      status: 'approved',
      exposed: false,
    });
    expect(Object.keys(saved).sort()).toEqual([
      'conceptId',
      'exposed',
      'format',
      'mode',
      'origin',
      'prompt',
      'questionId',
      'questionRevision',
      'status',
    ]);
    expect(JSON.stringify(saved)).not.toContain('A closure captures');
    expect(JSON.stringify(saved)).not.toContain('A promise');

    const preview = bank.get({ questionId: saved.questionId, questionRevision: 1 });
    expect(preview).toMatchObject({
      questionId: saved.questionId,
      status: 'approved',
      exposed: false,
      draft: {
        conceptId: 'concept-a',
        format: 'choice',
        options: ['A closure', 'A promise', 'A timer'],
        key: [1],
        reference: 'A closure captures its lexical environment.',
        hint: 'Think lexical scope.',
      },
    });
    expect(bank.canStart({ questionId: saved.questionId, questionRevision: 1 }, 'session-a')).toBe(
      true,
    );
  });

  test('revisions are immutable, edits supersede, and retirement overrides earlier pins', async () => {
    const { bank } = await createHarness();
    const rev1 = saveOk(bank, 'op-1', baseDraft());
    const pin1: ExercisePin = {
      questionId: rev1.questionId,
      questionRevision: rev1.questionRevision,
    };
    const rev2 = bank.save('op-2', baseDraft({ prompt: 'Explain closure capture instead.' }), pin1);
    expect(rev2).toMatchObject({ questionId: rev1.questionId, questionRevision: 2 });

    expect(bank.get(pin1)?.draft.prompt).toBe('Why does a closure keep captured bindings?');
    const list = bank.list();
    expect(list.questions).toHaveLength(1);
    expect(list.questions?.[0]?.questionRevision).toBe(2);
    expect(
      bank.select({ conceptId: 'concept-a', mode: 'recall', count: 8, repeat: true }),
    ).toHaveLength(1);

    expectDomainCode(
      () => bank.save('op-stale', baseDraft({ prompt: 'Stale edit after revision two.' }), pin1),
      EXERCISE_BANK_DOMAIN_CODES.staleRevision,
    );

    const retired = bank.retire({ questionId: rev2.questionId, questionRevision: 2 });
    expect(retired.status).toBe('retired');
    expect(bank.get(pin1)).toBeUndefined();
    expect(bank.get({ questionId: rev2.questionId, questionRevision: 2 })).toBeUndefined();
    expect(bank.canStart(pin1, 'session-a')).toBe(false);
    expect(bank.select({ conceptId: 'concept-a', mode: 'recall', count: 8, repeat: true })).toEqual(
      [],
    );
  });

  test('source withdrawal retires every revision and isWithdrawn is source-only', async () => {
    const { bank } = await createHarness();
    const sourced = bank.save(
      'op-source',
      baseDraft({ prompt: 'Sourced question one.', source: 'Interview bank, p. 4' }),
    );
    expect(sourced.origin).toBe('sourced');
    expect(sourced.source).toBe('Interview bank, p. 4');
    const pin1 = { questionId: sourced.questionId, questionRevision: 1 };
    const rev2 = bank.save(
      'op-source-2',
      baseDraft({ prompt: 'Sourced question two.', source: 'Interview bank, p. 5' }),
      pin1,
    );
    const pin2 = { questionId: rev2.questionId, questionRevision: 2 };
    const retired = bank.retire(pin2);
    expect(retired).toMatchObject({
      questionId: rev2.questionId,
      questionRevision: 2,
      origin: 'sourced',
      prompt: 'Source withdrawn',
      source: 'Source withdrawn',
      status: 'retired',
    });
    expect(JSON.stringify(retired)).not.toContain('Sourced question two.');
    expect(JSON.stringify(retired)).not.toContain('Interview bank, p. 5');
    const replayRev1 = bank.save(
      'op-source',
      baseDraft({ prompt: 'Sourced question one.', source: 'Interview bank, p. 4' }),
    );
    const replayRev2 = bank.save(
      'op-source-2',
      baseDraft({ prompt: 'Sourced question two.', source: 'Interview bank, p. 5' }),
      pin1,
    );
    for (const replay of [replayRev1, replayRev2]) {
      expect(replay).toMatchObject({
        origin: 'sourced',
        prompt: 'Source withdrawn',
        source: 'Source withdrawn',
        status: 'retired',
      });
      expect(JSON.stringify(replay)).not.toContain('Sourced question');
      expect(JSON.stringify(replay)).not.toContain('Interview bank');
    }
    expect(bank.isWithdrawn(pin1)).toBe(true);
    expect(bank.isWithdrawn(pin2)).toBe(true);
    expect(bank.get(pin1)).toBeUndefined();
    expect(bank.get(pin2)).toBeUndefined();
    expect(bank.list().questions).toEqual([]);
    expectDomainCode(() => bank.inspect(pin2), EXERCISE_BANK_DOMAIN_CODES.questionNotFound);

    const manual = saveOk(bank, 'op-manual', baseDraft({ prompt: 'Manual retire.' }));
    const manualPin = { questionId: manual.questionId, questionRevision: 1 };
    bank.retire(manualPin);
    expect(bank.isWithdrawn(manualPin)).toBe(false);
    expect(bank.list().questions?.map((item) => item.status)).toEqual(['retired']);
  });

  test('editing non-fingerprint fields creates revisions while exact duplicates are refused', async () => {
    const { bank } = await createHarness();
    const original = choiceDraft({ prompt: 'Choose the binding match.' });
    let saved = bank.save('op-edit-1', original);
    expect(saved.questionRevision).toBe(1);

    const edits: Partial<ExerciseDraft>[] = [
      { key: [2] },
      { reference: 'Updated reference.' },
      { reasoning: ['Explain the binding.'] },
      { hint: 'Trace the loop.' },
      { worked: 'The closure keeps the reference.' },
      { scaffold: 'Binding: ___' },
      { source: 'Textbook p. 9' },
      { source: 'Textbook p. 10' },
    ];
    let draft = original;
    for (const [index, edit] of edits.entries()) {
      const pin = { questionId: saved.questionId, questionRevision: saved.questionRevision };
      draft = { ...draft, ...edit };
      saved = bank.save(`op-edit-${index + 2}`, draft, pin);
      expect(saved.questionRevision).toBe(index + 2);
      const preview = bank.get({
        questionId: saved.questionId,
        questionRevision: saved.questionRevision,
      });
      expect(preview?.draft).toMatchObject(edit);
    }
    expect(saved).toMatchObject({
      questionRevision: edits.length + 1,
      origin: 'sourced',
      source: 'Textbook p. 10',
    });
    expectDomainCode(
      () =>
        bank.save('op-edit-duplicate', draft, {
          questionId: saved.questionId,
          questionRevision: saved.questionRevision,
        }),
      EXERCISE_BANK_DOMAIN_CODES.duplicate,
    );
  });

  test('persists across reopen without a provider', async () => {
    const { harness, reopen } = await createFileHarness();
    const saved = harness.bank.save('op-file', baseDraft());
    harness.db.close();
    const reopened = await reopen();
    const list = reopened.bank.list();
    expect(list.questions).toHaveLength(1);
    expect(list.questions?.[0]).toMatchObject({
      questionId: saved.questionId,
      questionRevision: 1,
      origin: 'manual',
      status: 'approved',
    });
    expect(
      reopened.bank.get({ questionId: saved.questionId, questionRevision: 1 })?.draft.prompt,
    ).toBe('Why does a closure keep captured bindings?');
  });

  test('upgrade adds the bank module to an existing daemon database', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ophinion-exercise-upgrade-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'daemon.db');
    const before = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
    before.close();
    const db = await openDaemonDatabase({
      path,
      modules: [chatSessionsModule, exerciseBankModule],
    });
    cleanups.push(() => {
      if (!db.isClosed) db.close();
    });
    const { bank } = await createHarness({ database: db });
    const saved = bank.save('op-upgrade', baseDraft());
    expect(bank.list().questions?.[0]?.questionId).toBe(saved.questionId);
    db.close();
    const reopened = await openDaemonDatabase({
      path,
      modules: [chatSessionsModule, exerciseBankModule],
    });
    cleanups.push(() => {
      if (!reopened.isClosed) reopened.close();
    });
    const { bank: reopenedBank } = await createHarness({ database: reopened });
    expect(reopenedBank.list().questions?.[0]?.status).toBe('approved');
  });
});

describe('ExerciseBank validation', () => {
  test('rejects unsafe Markdown, script links, handler text, bad fields and malformed keys', async () => {
    const { bank } = await createHarness();
    const invalidDrafts: unknown[] = [
      baseDraft({ prompt: '<script>alert(1)</script>' }),
      baseDraft({ prompt: 'Click <img src=x onerror=alert(1)>' }),
      baseDraft({ prompt: 'Read [this](javascript:alert(1))' }),
      baseDraft({ prompt: 'Text with onclick=alert(1)' }),
      baseDraft({ prompt: 'x'.repeat(4097) }),
      baseDraft({ reference: '' }),
      baseDraft({ format: 'choice', options: ['A', 'A'], key: [1] }),
      baseDraft({ format: 'choice', options: ['A'], key: [1] }),
      baseDraft({ format: 'choice', options: ['A', 'B'], key: [3] }),
      baseDraft({ format: 'choice', options: ['A', 'B'], key: [0] }),
      baseDraft({ format: 'choice', options: ['A', 'B'], key: [1, 2] }),
      baseDraft({ format: 'multiChoice', options: ['A', 'B'], key: [1, 1] }),
      baseDraft({ format: 'ordering', options: ['A', 'B'], key: [1] }),
      baseDraft({ format: 'answer', options: ['A', 'B'], key: [1] }),
      baseDraft({ format: 'answer', key: [1] }),
      baseDraft({ reasoning: [] }),
      baseDraft({ reasoning: ['one', 'two', 'three', 'four'] }),
      baseDraft({ reasoning: ['   '] }),
      baseDraft({ hint: 'h'.repeat(1025) }),
      baseDraft({ source: 's'.repeat(301) }),
      { ...baseDraft(), unknownField: true },
    ];
    for (const [index, draft] of invalidDrafts.entries()) {
      expectDomainCode(
        () => bank.save(`invalid-${index}`, draft as ExerciseDraft),
        EXERCISE_BANK_DOMAIN_CODES.invalidInput,
      );
    }
    expect(bank.list().questions).toEqual([]);
  });

  test('accepts inert fenced code and reasoning prompts, and rejects generated source claims', async () => {
    const { bank } = await createHarness();
    const saved = bank.save(
      'op-code',
      baseDraft({
        prompt: 'Predict the output.\n\n```js\nconsole.log(1 < 2 && "onclick=")\n```',
        reasoning: ['Explain the condition.', 'Name the stale closure.'],
        hint: 'Trace the callback.',
        worked: 'Start from the current value.',
        scaffold: 'Condition: ___',
      }),
    );
    expect(saved.status).toBe('approved');
    expect(
      bank.get({ questionId: saved.questionId, questionRevision: 1 })?.draft.reasoning,
    ).toEqual(['Explain the condition.', 'Name the stale closure.']);
    expectDomainCode(
      () =>
        bank.generate(
          'op-generated-source',
          [baseDraft({ prompt: 'Generated with source.', source: 'Real interview' })],
          false,
        ),
      EXERCISE_BANK_DOMAIN_CODES.sourceNotAllowed,
    );
    expect(bank.list().questions).toHaveLength(1);

    const sourced = bank.save(
      'op-sourced',
      baseDraft({ prompt: 'Sourced edit source check.', source: 'Textbook p. 1' }),
    );
    expectDomainCode(
      () =>
        bank.save('op-sourced-edit', baseDraft({ prompt: 'Sourced edit without source.' }), {
          questionId: sourced.questionId,
          questionRevision: 1,
        }),
      EXERCISE_BANK_DOMAIN_CODES.sourceRequired,
    );
  });

  test('redacts secrets before persistence and keeps keys out of summaries', async () => {
    const { bank } = await createHarness();
    const saved = bank.save(
      'op-redact',
      baseDraft({
        prompt: 'Answer uses SECRET token.',
        reference: 'Reference mentions SECRET.',
        source: 'SECRET source locator',
      }),
    );
    expect(saved.prompt).toBe('Answer uses [redacted] token.');
    expect(saved.source).toBe('[redacted] source locator');
    expect(JSON.stringify(saved)).not.toContain('SECRET');
    const preview = bank.get({ questionId: saved.questionId, questionRevision: 1 });
    expect(preview?.draft.reference).toBe('Reference mentions [redacted].');
    expect(JSON.stringify(preview)).not.toContain('SECRET');
  });

  test('rejects duplicate fingerprints after whitespace normalization', async () => {
    const { bank } = await createHarness();
    bank.save('op-1', baseDraft());
    expectDomainCode(
      () =>
        bank.save(
          'op-2',
          baseDraft({ prompt: '  Why   does a closure keep captured bindings?  ' }),
        ),
      EXERCISE_BANK_DOMAIN_CODES.duplicate,
    );
    bank.generate('op-gen', [choiceDraft({ prompt: 'Generated unique.' })], false);
    expectDomainCode(
      () => bank.save('op-3', choiceDraft({ prompt: 'Generated   unique.' })),
      EXERCISE_BANK_DOMAIN_CODES.duplicate,
    );
  });
});

describe('ExerciseBank generation, batches and idempotency', () => {
  test('batch generation is atomic and rejects duplicates or invalid candidates', async () => {
    const { bank } = await createHarness();
    bank.save('op-existing', baseDraft({ prompt: 'Already stored prompt.' }));
    const before = bank.list().questions?.length;
    expectDomainCode(
      () =>
        bank.generate(
          'op-batch-bad',
          [
            baseDraft({ prompt: 'Fresh valid prompt.' }),
            baseDraft({ prompt: 'Fresh invalid?', format: 'choice', options: ['A'], key: [1] }),
          ],
          false,
        ),
      EXERCISE_BANK_DOMAIN_CODES.invalidInput,
    );
    expect(bank.list().questions?.length).toBe(before);

    expectDomainCode(
      () =>
        bank.generate(
          'op-batch-dupe',
          [
            baseDraft({ prompt: 'Same batch prompt.' }),
            baseDraft({ prompt: 'Same  batch prompt.' }),
          ],
          false,
        ),
      EXERCISE_BANK_DOMAIN_CODES.duplicate,
    );
    expect(bank.list().questions?.length).toBe(before);

    expectDomainCode(
      () =>
        bank.generate(
          'op-batch-existing',
          [baseDraft({ prompt: 'Already stored prompt.' })],
          false,
        ),
      EXERCISE_BANK_DOMAIN_CODES.duplicate,
    );
    expect(bank.list().questions?.length).toBe(before);
  });

  test('generated candidates wait for approval; approval is idempotent and preserves exposure', async () => {
    const { bank } = await createHarness();
    const [pin] = bank.generate('op-gen', [choiceDraft({ prompt: 'Candidate question.' })], false);
    if (pin === undefined) throw new Error('Expected generated pin');
    expect(pin.questionRevision).toBe(1);
    expect(bank.list().questions?.map((item) => item.status)).toEqual(['candidate']);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);
    expect(bank.get(pin)).toBeUndefined();
    expect(bank.canStart(pin, 'session-a')).toBe(false);
    expectDomainCode(() => bank.approve(pin), EXERCISE_BANK_DOMAIN_CODES.inspectionRequired);
    bank.expose([pin]);
    expectDomainCode(() => bank.approve(pin), EXERCISE_BANK_DOMAIN_CODES.inspectionRequired);

    const preview = bank.inspect(pin);
    expect(preview.status).toBe('candidate');
    expect(preview.exposed).toBe(true);
    expect(bank.get(pin)).toBeUndefined();

    const approved = bank.approve(pin);
    expect(approved).toMatchObject({ status: 'approved', exposed: true });
    expect(bank.approve(pin)).toEqual(approved);
    expect(bank.list().questions?.map((item) => item.status)).toEqual(['approved']);
    expect(bank.get(pin)?.exposed).toBe(true);
    expect(bank.canStart(pin, 'session-a')).toBe(true);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: false })).toEqual([]);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })[0]).toMatchObject({
      questionId: pin.questionId,
      exposed: true,
    });
  });

  test('operation ids are idempotent and scoped per session', async () => {
    const { bank } = await createHarness();
    const first = bank.save(
      'save-1',
      baseDraft({ prompt: 'Session A prompt.' }),
      undefined,
      'session-a',
    );
    expect(
      bank.save('save-1', baseDraft({ prompt: 'Session A prompt.' }), undefined, 'session-a'),
    ).toEqual(first);
    expectDomainCode(
      () =>
        bank.save('save-1', baseDraft({ prompt: 'Different payload.' }), undefined, 'session-a'),
      EXERCISE_BANK_DOMAIN_CODES.operationConflict,
    );
    const second = bank.save(
      'save-1',
      baseDraft({ prompt: 'Session B prompt.' }),
      undefined,
      'session-b',
    );
    expect(second.questionId).not.toBe(first.questionId);
    expect(bank.list().questions).toHaveLength(2);

    const pins = bank.generate(
      'gen-1',
      [baseDraft({ prompt: 'Generated once.' })],
      false,
      'session-a',
    );
    expect(
      bank.generate('gen-1', [baseDraft({ prompt: 'Generated once.' })], false, 'session-a'),
    ).toEqual(pins);
    expect(bank.list().questions).toHaveLength(3);
  });

  test('one-off private questions stay bound to their session until promotion', async () => {
    const { bank } = await createHarness();
    expectDomainCode(
      () => bank.generate('op-private-nosession', [baseDraft({ prompt: 'Private prompt.' })], true),
      EXERCISE_BANK_DOMAIN_CODES.invalidInput,
    );
    const [pin] = bank.generate(
      'op-private',
      [choiceDraft({ prompt: 'Private one-off.' })],
      true,
      'session-a',
    );
    if (pin === undefined) throw new Error('Expected private pin');
    expect(bank.list().questions).toEqual([]);
    expect(bank.list(undefined, undefined, 'session-b').questions).toEqual([]);
    expect(bank.list(undefined, undefined, 'session-a').questions?.[0]).toMatchObject({
      questionId: pin.questionId,
      status: 'private',
    });
    expect(bank.get(pin)).toBeUndefined();
    expect(bank.get(pin, 'session-b')).toBeUndefined();
    expect(bank.get(pin, 'session-a')?.draft).toMatchObject({
      prompt: 'Private one-off.',
      key: [1],
    });
    expect(bank.canStart(pin, 'session-b')).toBe(false);
    expect(bank.canStart(pin, 'session-a')).toBe(true);
    expectDomainCode(
      () => bank.inspect(pin, 'session-b'),
      EXERCISE_BANK_DOMAIN_CODES.questionNotFound,
    );
    expectDomainCode(
      () => bank.approve(pin, 'session-b'),
      EXERCISE_BANK_DOMAIN_CODES.questionNotFound,
    );
    expect(bank.get(pin, 'session-a')?.exposed).toBe(false);
    expectDomainCode(
      () => bank.approve(pin, 'session-a'),
      EXERCISE_BANK_DOMAIN_CODES.inspectionRequired,
    );
    bank.expose([pin]);
    expectDomainCode(
      () => bank.approve(pin, 'session-a'),
      EXERCISE_BANK_DOMAIN_CODES.inspectionRequired,
    );

    const inspected = bank.inspect(pin, 'session-a');
    expect(inspected).toMatchObject({ status: 'private', exposed: true });
    const promoted = bank.approve(pin, 'session-a');
    expect(promoted).toMatchObject({ status: 'approved', exposed: true });
    expect(bank.get(pin)?.draft.prompt).toBe('Private one-off.');
    expect(bank.list(undefined, undefined, 'session-b').questions?.[0]).toMatchObject({
      questionId: pin.questionId,
      status: 'approved',
    });
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: false })).toEqual([]);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })[0]?.exposed).toBe(true);
  });

  test('save cannot promote a private revision; approval still requires inspection', async () => {
    const { bank } = await createHarness();
    const draft = baseDraft({ prompt: 'Private review before promotion.' });
    const [pin] = bank.generate('op-private', [draft], true, 'session-a');
    if (pin === undefined) throw new Error('Expected private pin');
    expectDomainCode(
      () => bank.save('op-save-wrong-session', draft, pin, 'session-b'),
      EXERCISE_BANK_DOMAIN_CODES.questionNotFound,
    );
    expectDomainCode(
      () => bank.save('op-save-private', draft, pin, 'session-a'),
      EXERCISE_BANK_DOMAIN_CODES.invalidState,
    );
    expect(bank.get(pin, 'session-a')?.status).toBe('private');
    expectDomainCode(
      () => bank.approve(pin, 'session-a'),
      EXERCISE_BANK_DOMAIN_CODES.inspectionRequired,
    );
    bank.inspect(pin, 'session-a');
    const promoted = bank.approve(pin, 'session-a');
    expect(promoted).toMatchObject({
      questionId: pin.questionId,
      questionRevision: 1,
      status: 'approved',
    });
  });

  test('disputed private approval requires a fresh inspection before bank reuse', async () => {
    const { bank } = await createHarness();
    const [pin] = bank.generate(
      'op-private-disputed',
      [baseDraft({ prompt: 'Private disputed review.' })],
      true,
      'session-a',
    );
    if (pin === undefined) throw new Error('Expected private pin');
    bank.inspect(pin, 'session-a');
    bank.dispute(pin, 'session-a');
    expect(bank.list(undefined, undefined, 'session-a').questions?.[0]?.status).toBe('disputed');
    expect(bank.list(undefined, undefined, 'session-b').questions).toEqual([]);
    expectDomainCode(
      () => bank.approve(pin, 'session-a'),
      EXERCISE_BANK_DOMAIN_CODES.inspectionRequired,
    );
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);
    bank.inspect(pin, 'session-a');
    const approved = bank.approve(pin, 'session-a');
    expect(approved).toMatchObject({ status: 'approved', exposed: true });
    expect(bank.list(undefined, undefined, 'session-b').questions?.[0]?.status).toBe('approved');
  });
});

describe('ExerciseBank selection, exposure, staleness and disputes', () => {
  test('prefers unseen items and supported repeat labeling; manual save is not exposure', async () => {
    const { bank } = await createHarness();
    const first = saveOk(bank, 'op-1', baseDraft({ prompt: 'First unseen.' }));
    const second = saveOk(bank, 'op-2', baseDraft({ prompt: 'Second unseen.' }));
    expect(bank.get({ questionId: first.questionId, questionRevision: 1 })?.exposed).toBe(false);
    const unseen = bank.select({ conceptId: 'concept-a', count: 8, repeat: false });
    expect(unseen.map((item) => item.questionId)).toEqual([first.questionId, second.questionId]);

    const pin = { questionId: first.questionId, questionRevision: 1 };
    bank.inspect(pin);
    const withUnseen = bank.select({ conceptId: 'concept-a', count: 8, repeat: true });
    expect(withUnseen.map((item) => item.questionId)).toEqual([
      second.questionId,
      first.questionId,
    ]);
    expect(withUnseen[0]?.exposed).toBe(false);
    expect(withUnseen[1]?.exposed).toBe(true);
    expect(
      bank
        .select({ conceptId: 'concept-a', count: 8, repeat: false })
        .map((item) => item.questionId),
    ).toEqual([second.questionId]);

    bank.expose([{ questionId: second.questionId, questionRevision: 1 }]);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: false })).toEqual([]);

    const edited = bank.save('op-edit', baseDraft({ prompt: 'First unseen edited.' }), pin);
    expect(
      bank.get({ questionId: edited.questionId, questionRevision: edited.questionRevision })
        ?.exposed,
    ).toBe(true);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: false })).toEqual([]);
  });

  test('selection filters by concept, mode, eligibility, exclusion and prefers guided items', async () => {
    const { bank, eligible } = await createHarness();
    const plain = saveOk(bank, 'op-plain', baseDraft({ prompt: 'Plain recall prompt.' }));
    const worked = saveOk(
      bank,
      'op-worked',
      baseDraft({ prompt: 'Worked recall prompt.', worked: 'Worked solution.' }),
    );
    const guided = saveOk(
      bank,
      'op-guided',
      baseDraft({
        prompt: 'Guided recall prompt.',
        worked: 'Worked solution.',
        scaffold: 'Fill the blank.',
      }),
    );
    saveOk(bank, 'op-diag', baseDraft({ prompt: 'Diagnostic prompt.', mode: 'diagnostic' }));
    saveOk(
      bank,
      'op-other',
      baseDraft({ prompt: 'Other concept prompt.', conceptId: 'concept-b' }),
    );

    expect(
      bank
        .select({ conceptId: 'concept-a', mode: 'recall', count: 8, repeat: false })
        .map((item) => item.questionId),
    ).toEqual([plain.questionId, worked.questionId, guided.questionId]);
    expect(
      bank
        .select({ conceptId: 'concept-a', mode: 'recall', count: 8, repeat: false, guided: true })
        .map((item) => item.questionId),
    ).toEqual([guided.questionId, worked.questionId, plain.questionId]);
    expect(
      bank.select({
        conceptId: 'concept-a',
        mode: 'recall',
        count: 8,
        repeat: false,
        exclude: [{ questionId: worked.questionId, questionRevision: 1 }],
      }),
    ).toHaveLength(2);
    expect(bank.select({ conceptId: 'concept-a', count: 0, repeat: false })).toEqual([]);
    expectDomainCode(
      () => bank.select({ conceptId: 'concept-a', count: 9, repeat: false }),
      EXERCISE_BANK_DOMAIN_CODES.invalidInput,
    );

    eligible.delete('concept-a');
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);
    expect(bank.select({ conceptId: 'concept-b', count: 8, repeat: true })).toHaveLength(1);
  });

  test('excludedIds skips all revisions of in-progress questions and returns empty when none remain', async () => {
    const { bank } = await createHarness();
    const excludedUnseen = saveOk(
      bank,
      'op-excluded',
      baseDraft({ prompt: 'Excluded unseen question.' }),
    );
    const excludedPin = {
      questionId: excludedUnseen.questionId,
      questionRevision: excludedUnseen.questionRevision,
    };
    const edited = bank.save(
      'op-excluded-edit',
      baseDraft({ prompt: 'Excluded unseen question edited.' }),
      excludedPin,
    );
    expect(edited.questionRevision).toBe(2);
    const available = saveOk(
      bank,
      'op-available',
      baseDraft({ prompt: 'Available unseen question.' }),
    );

    const manyExcluded = new Set<string>([
      excludedUnseen.questionId,
      ...Array.from({ length: 200 }, (_, index) => `already-answering-${index}`),
    ]);
    expect(
      bank
        .select({ conceptId: 'concept-a', count: 8, repeat: false }, manyExcluded)
        .map((item) => item.questionId),
    ).toEqual([available.questionId]);

    const allExcluded = new Set([excludedUnseen.questionId, available.questionId]);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: false }, allExcluded)).toEqual(
      [],
    );

    bank.inspect({ questionId: available.questionId, questionRevision: 1 });
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: false }, manyExcluded)).toEqual(
      [],
    );
    expect(
      bank
        .select({ conceptId: 'concept-a', count: 8, repeat: true }, manyExcluded)
        .map((item) => item.questionId),
    ).toEqual([available.questionId]);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true }, allExcluded)).toEqual(
      [],
    );
    expect(
      bank.select(
        {
          conceptId: 'concept-a',
          count: 8,
          repeat: true,
          exclude: [{ questionId: available.questionId, questionRevision: 1 }],
        },
        manyExcluded,
      ),
    ).toEqual([]);
  });

  test('guided preference does not defeat unseen-before-repeat', async () => {
    const { bank } = await createHarness();
    const seenGuided = saveOk(
      bank,
      'op-seen',
      baseDraft({
        prompt: 'Seen guided prompt.',
        worked: 'Worked.',
        scaffold: 'Scaffold.',
      }),
    );
    const unseenPlain = saveOk(bank, 'op-unseen', baseDraft({ prompt: 'Unseen plain prompt.' }));
    bank.inspect({ questionId: seenGuided.questionId, questionRevision: 1 });
    expect(
      bank
        .select({ conceptId: 'concept-a', count: 8, repeat: true, guided: true })
        .map((item) => item.questionId),
    ).toEqual([unseenPlain.questionId, seenGuided.questionId]);
  });

  test('get preserves pinned revisions after schedule changes; selection and staleness recheck concept', async () => {
    const { bank, versions, eligible } = await createHarness();
    const saved = saveOk(bank, 'op-1', baseDraft());
    const pin = { questionId: saved.questionId, questionRevision: 1 };

    eligible.delete('concept-a');
    expect(bank.get(pin)?.prompt).toBe(saved.prompt);
    expect(bank.canStart(pin, 'session-a')).toBe(false);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);

    eligible.add('concept-a');
    versions.set('concept-a', 'v2');
    const list = bank.list();
    expect(list.questions?.[0]?.status).toBe('stale');
    expect(bank.get(pin)).toBeUndefined();
    expect(bank.canStart(pin, 'session-a')).toBe(false);
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);
    expectDomainCode(() => bank.approve(pin), EXERCISE_BANK_DOMAIN_CODES.conceptStale);

    const rev2 = bank.save('op-2', baseDraft(), pin);
    expect(rev2.questionRevision).toBe(2);
    expect(bank.get({ questionId: rev2.questionId, questionRevision: 2 })?.status).toBe('approved');
    expect(bank.get(pin)).toBeUndefined();

    versions.delete('concept-a');
    expect(bank.get({ questionId: rev2.questionId, questionRevision: 2 })).toBeUndefined();
    expectDomainCode(
      () => bank.save('op-3', baseDraft({ prompt: 'Removed concept.' })),
      EXERCISE_BANK_DOMAIN_CODES.conceptMissing,
    );
  });

  test('disputes hide revisions from reuse and allow assessment revalidation only', async () => {
    const { bank, versions } = await createHarness();
    const saved = saveOk(bank, 'op-1', baseDraft());
    const pin = { questionId: saved.questionId, questionRevision: 1 };
    bank.inspect(pin);
    bank.dispute(pin);
    expect(bank.hasSeenSolution(pin)).toBe(true);
    expect(bank.list().questions?.[0]?.status).toBe('disputed');
    expect(bank.select({ conceptId: 'concept-a', count: 8, repeat: true })).toEqual([]);
    expect(bank.get(pin)).toBeUndefined();
    expect(bank.canStart(pin, 'session-a')).toBe(false);
    expect(bank.get(pin, undefined, true)).toMatchObject({ status: 'disputed' });
    expectDomainCode(() => bank.approve(pin), EXERCISE_BANK_DOMAIN_CODES.inspectionRequired);

    versions.set('concept-a', 'v2');
    expect(bank.get(pin, undefined, true)).toBeUndefined();
    versions.set('concept-a', 'v1');
    bank.inspect(pin);
    const approved = bank.approve(pin);
    expect(approved.status).toBe('approved');
    expect(bank.get(pin)?.status).toBe('approved');
  });

  test('transactional exposeIn and disputeIn hooks run without nested transactions', async () => {
    const { bank, db } = await createHarness();
    const saved = saveOk(bank, 'op-1', baseDraft());
    const pin = { questionId: saved.questionId, questionRevision: 1 };
    db.write((sql) => {
      bank.exposeIn(sql, [pin]);
    });
    expect(bank.get(pin)?.exposed).toBe(true);
    db.write((sql) => {
      bank.disputeIn(sql, pin);
    });
    expect(bank.list().questions?.[0]?.status).toBe('disputed');
  });

  test('hasSeenSolution tracks inspection or released solution, not mere exposure, and survives edits', async () => {
    const { bank, db } = await createHarness();
    const inspectedQuestion = saveOk(
      bank,
      'op-seen-1',
      baseDraft({ prompt: 'Seen via inspection.' }),
    );
    const inspectedPin = {
      questionId: inspectedQuestion.questionId,
      questionRevision: inspectedQuestion.questionRevision,
    };
    expect(bank.hasSeenSolution(inspectedPin)).toBe(false);
    bank.expose([inspectedPin]);
    expect(bank.get(inspectedPin)?.exposed).toBe(true);
    expect(bank.hasSeenSolution(inspectedPin)).toBe(false);
    bank.inspect(inspectedPin);
    expect(bank.hasSeenSolution(inspectedPin)).toBe(true);

    const solutionQuestion = saveOk(
      bank,
      'op-seen-2',
      baseDraft({ prompt: 'Seen via released solution.' }),
    );
    const solutionPin = {
      questionId: solutionQuestion.questionId,
      questionRevision: solutionQuestion.questionRevision,
    };
    db.write((sql) => {
      bank.exposeSolutionIn(sql, [solutionPin]);
    });
    expect(bank.hasSeenSolution(solutionPin)).toBe(true);
    expect(bank.get(solutionPin)?.exposed).toBe(false);

    const editedAfterInspection = bank.save(
      'op-seen-edit-1',
      baseDraft({ prompt: 'Edited seen inspection prompt.' }),
      inspectedPin,
    );
    expect(
      bank.hasSeenSolution({
        questionId: editedAfterInspection.questionId,
        questionRevision: editedAfterInspection.questionRevision,
      }),
    ).toBe(true);
    const editedAfterSolution = bank.save(
      'op-seen-edit-2',
      baseDraft({ prompt: 'Edited seen solution prompt.' }),
      solutionPin,
    );
    expect(
      bank.hasSeenSolution({
        questionId: editedAfterSolution.questionId,
        questionRevision: editedAfterSolution.questionRevision,
      }),
    ).toBe(true);
    expect(bank.hasSeenSolution({ questionId: 'missing-question', questionRevision: 1 })).toBe(
      false,
    );
  });

  test('list is bounded and paginates stably across more than one page', async () => {
    const { bank } = await createHarness();
    const created: string[] = [];
    for (let index = 0; index < 101; index += 1) {
      const saved = saveOk(
        bank,
        `op-page-${index}`,
        baseDraft({ prompt: `Paged prompt ${index}.` }),
      );
      created.push(saved.questionId);
    }
    const first = bank.list();
    expect(first.questions).toHaveLength(100);
    expect(typeof first.before).toBe('string');
    const second = bank.list(undefined, first.before);
    expect(second.questions).toHaveLength(1);
    expect(second.before).toBeUndefined();
    const seen = new Set([
      ...(first.questions ?? []).map((item) => item.questionId),
      ...(second.questions ?? []).map((item) => item.questionId),
    ]);
    expect(seen.size).toBe(101);
    expect([...seen].sort()).toEqual([...created].sort());
  });
});
