import { describe, expect, test } from 'vitest';
import { programDocumentDigest } from '@ophinion/program';
import {
  LEARNING_DAY_MS,
  LEARNING_PLAN_MAX_LIMIT,
  LEARNING_SCHEMA_VERSION,
  type AttemptMode,
  type AttemptOutcome,
  type LearningJournalEvent,
  type LearningJournalRecord,
} from '@ophinion/protocol/learning/descriptor';
import { SyncDomainError } from '../sync/errors.js';
import {
  computePlan,
  createInitialState,
  deriveConceptView,
  deriveConceptViews,
  intervalDaysForStage,
  masteryForEvidence,
  parseSerializedLearningState,
  reduceEvent,
  replayEvents,
  restoreState,
  serializeState,
  validateAttemptIntent,
  validateGraphIntent,
  validateProgramIntent,
  type LearningState,
} from './model.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

class Harness {
  state: LearningState = createInitialState();
  records: LearningJournalRecord[] = [];
  seq = 0;
  at = iso(t0);

  apply(event: LearningJournalEvent): LearningState {
    this.seq += 1;
    const record: LearningJournalRecord = {
      ...event,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      seq: this.seq,
      recordedAt: this.at,
    };
    this.records.push(record);
    this.state = reduceEvent(this.state, record);
    return this.state;
  }

  upsert(
    id: string,
    options: { title?: string; description?: string; topic?: string } = {},
  ): LearningState {
    return this.apply({
      type: 'concept.upserted',
      payload: {
        concept: {
          id,
          title: options.title ?? `Concept ${id}`,
          ...(options.description !== undefined ? { description: options.description } : {}),
          topic: options.topic ?? 'general',
        },
      },
    });
  }

  prerequisites(conceptId: string, prerequisites: string[]): LearningState {
    return this.apply({
      type: 'concept.prerequisites_set',
      payload: { conceptId, prerequisites },
    });
  }

  attempt(
    conceptId: string,
    mode: AttemptMode,
    outcome: AttemptOutcome,
    attemptId = `attempt-${this.seq + 1}`,
  ): LearningState {
    return this.apply({
      type: 'attempt.recorded',
      payload: { attemptId, conceptId, mode, outcome },
    });
  }
}

function expectDomainError(work: () => unknown, code: string, domainCode: string): SyncDomainError {
  let caught: unknown;
  try {
    work();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SyncDomainError);
  if (!(caught instanceof SyncDomainError)) throw caught;
  expect(caught.code).toBe(code);
  expect(caught.domainCode).toBe(domainCode);
  return caught;
}

describe('learning graph validation', () => {
  test('defaults omitted topic to general and preserves supplied fields', () => {
    const state = createInitialState();
    const event = validateGraphIntent(state, {
      kind: 'upsertConcept',
      concept: { id: 'a', title: 'Alpha', description: 'Details' },
    });
    expect(event).toEqual({
      type: 'concept.upserted',
      payload: {
        concept: { id: 'a', title: 'Alpha', description: 'Details', topic: 'general' },
      },
    });
    const topicEvent = validateGraphIntent(state, {
      kind: 'upsertConcept',
      concept: { id: 'b', title: 'Beta', topic: 'math' },
    });
    expect(topicEvent).toMatchObject({ payload: { concept: { topic: 'math' } } });
  });

  test('rejects malformed intents, blank text and duplicate prerequisite lists', () => {
    const state = createInitialState();
    expectDomainError(
      () => validateGraphIntent(state, { kind: 'unknown' }),
      'invalid_request',
      'learning.invalid_input',
    );
    expectDomainError(
      () =>
        validateGraphIntent(state, {
          kind: 'upsertConcept',
          concept: { id: 'a', title: '   ' },
        }),
      'invalid_request',
      'learning.invalid_input',
    );
    state.concepts.set('a', {
      id: 'a',
      title: 'Alpha',
      topic: 'general',
      prerequisites: [],
      createdAt: iso(t0),
      updatedAt: iso(t0),
    });
    expectDomainError(
      () =>
        validateGraphIntent(state, {
          kind: 'setPrerequisites',
          conceptId: 'a',
          prerequisites: ['a', 'a'],
        }),
      'invalid_request',
      'learning.invalid_input',
    );
  });

  test('enforces the concept count bound while still allowing updates to existing concepts', () => {
    const state = createInitialState();
    for (let index = 0; index < 1024; index += 1) {
      const id = `c${index}`;
      state.concepts.set(id, {
        id,
        title: id,
        topic: 'general',
        prerequisites: [],
        createdAt: iso(t0),
        updatedAt: iso(t0),
      });
      state.evidence.set(id, {
        attemptCount: 0,
        lastAttemptAt: null,
        lastOutcome: null,
        stage: 0,
        dueAt: null,
        needsReexplanation: false,
        masterySource: null,
        diagnosticMastered: false,
        lastDiagnosticOutcome: null,
      });
    }
    expectDomainError(
      () =>
        validateGraphIntent(state, {
          kind: 'upsertConcept',
          concept: { id: 'overflow', title: 'Overflow' },
        }),
      'rejected',
      'learning.concepts_limit',
    );
    expect(
      validateGraphIntent(state, {
        kind: 'upsertConcept',
        concept: { id: 'c0', title: 'Updated' },
      }),
    ).toMatchObject({ payload: { concept: { id: 'c0', title: 'Updated' } } });
  });

  test('rejects missing concepts, missing prerequisites, self references and cycles', () => {
    const state = createInitialState();
    expectDomainError(
      () =>
        validateGraphIntent(state, {
          kind: 'setPrerequisites',
          conceptId: 'missing',
          prerequisites: [],
        }),
      'not_found',
      'learning.concept_missing',
    );
    expectDomainError(
      () =>
        validateGraphIntent(state, {
          kind: 'removeConcept',
          conceptId: 'missing',
        }),
      'not_found',
      'learning.concept_missing',
    );

    const harness = new Harness();
    harness.upsert('a');
    harness.upsert('b');
    harness.upsert('c');
    expectDomainError(
      () =>
        validateGraphIntent(harness.state, {
          kind: 'setPrerequisites',
          conceptId: 'a',
          prerequisites: ['missing'],
        }),
      'not_found',
      'learning.prerequisite_missing',
    );
    expectDomainError(
      () =>
        validateGraphIntent(harness.state, {
          kind: 'setPrerequisites',
          conceptId: 'a',
          prerequisites: ['a'],
        }),
      'conflict',
      'learning.prerequisite_cycle',
    );
    harness.prerequisites('a', ['b']);
    harness.prerequisites('b', ['c']);
    expectDomainError(
      () =>
        validateGraphIntent(harness.state, {
          kind: 'setPrerequisites',
          conceptId: 'c',
          prerequisites: ['a'],
        }),
      'conflict',
      'learning.prerequisite_cycle',
    );
    expect(
      validateGraphIntent(harness.state, {
        kind: 'setPrerequisites',
        conceptId: 'c',
        prerequisites: [],
      }),
    ).toEqual({
      type: 'concept.prerequisites_set',
      payload: { conceptId: 'c', prerequisites: [] },
    });
  });

  test('blocks removal while another concept depends on it', () => {
    const harness = new Harness();
    harness.upsert('a');
    harness.upsert('b');
    harness.prerequisites('b', ['a']);
    expectDomainError(
      () => validateGraphIntent(harness.state, { kind: 'removeConcept', conceptId: 'a' }),
      'conflict',
      'learning.has_dependents',
    );
    expect(validateGraphIntent(harness.state, { kind: 'removeConcept', conceptId: 'b' })).toEqual({
      type: 'concept.removed',
      payload: { conceptId: 'b' },
    });
  });

  test('validates attempts against existing concepts and builds daemon payloads', () => {
    const harness = new Harness();
    harness.upsert('a');
    expectDomainError(
      () =>
        validateAttemptIntent(harness.state, {
          kind: 'recordAttempt',
          attempt: { conceptId: 'missing', mode: 'recall', outcome: 'correct' },
        }),
      'not_found',
      'learning.concept_missing',
    );
    expectDomainError(
      () =>
        validateAttemptIntent(harness.state, {
          kind: 'recordAttempt',
          attempt: { conceptId: 'a', mode: 'nope', outcome: 'correct' },
        }),
      'invalid_request',
      'learning.invalid_input',
    );
    const attempt = validateAttemptIntent(harness.state, {
      kind: 'recordAttempt',
      attempt: {
        conceptId: 'a',
        mode: 'explain',
        outcome: 'partial',
        sessionId: 'session-1',
        selfExplanation: 'Missed one step',
        answeredAt: iso(t0),
      },
    });
    expect(attempt).toEqual({
      conceptId: 'a',
      mode: 'explain',
      outcome: 'partial',
      sessionId: 'session-1',
      selfExplanation: 'Missed one step',
      answeredAt: iso(t0),
    });
    expectDomainError(
      () =>
        validateAttemptIntent(harness.state, {
          kind: 'recordAttempt',
          attempt: {
            conceptId: 'a',
            mode: 'recall',
            outcome: 'correct',
            exercise: {
              questionId: 'question-1',
              questionRevision: 1,
              format: 'choice',
              assistance: 'none',
            },
          },
        }),
      'invalid_request',
      'learning.invalid_input',
    );
  });

  test('replays exercise evidence across every attempt mode without changing derived progress', () => {
    const modes = ['diagnostic', 'recall', 'explain', 'code_reading'] as const;
    const outcomes = ['correct', 'partial', 'correct', 'incorrect'] as const;
    const formats = ['answer', 'choice', 'multiChoice', 'ordering'] as const;
    const assistance = ['none', 'hint', 'scaffold', 'revealed'] as const;
    const records = (includeExercise: boolean): LearningJournalRecord[] => [
      {
        schemaVersion: LEARNING_SCHEMA_VERSION,
        seq: 1,
        recordedAt: iso(t0),
        type: 'concept.upserted',
        payload: { concept: { id: 'a', title: 'Alpha', topic: 'general' } },
      },
      ...modes.map((mode, index): LearningJournalRecord => ({
        schemaVersion: LEARNING_SCHEMA_VERSION,
        seq: index + 2,
        recordedAt: iso(t0 + (index + 1) * 1000),
        type: 'attempt.recorded',
        payload: {
          attemptId: `attempt-${index + 1}`,
          conceptId: 'a',
          mode,
          outcome: outcomes[index]!,
          ...(includeExercise
            ? {
                exercise: {
                  questionId: `question-${index + 1}`,
                  questionRevision: index + 1,
                  format: formats[index]!,
                  assistance: assistance[index]!,
                },
              }
            : {}),
        },
      })),
    ];

    const withoutExercise = replayEvents(records(false));
    const withExercise = replayEvents(records(true));
    expect(serializeState(withExercise)).toEqual(serializeState(withoutExercise));
    expect(deriveConceptView(withExercise, 'a')).toEqual(deriveConceptView(withoutExercise, 'a'));
    const restored = restoreState(parseSerializedLearningState(serializeState(withExercise))!);
    expect(serializeState(restored)).toEqual(serializeState(withExercise));
  });
});

describe('mastery, diagnostics and spaced repetition', () => {
  test('starts unseen and advances through the interval ladder on correct attempts', () => {
    const harness = new Harness();
    harness.upsert('a');
    const initial = deriveConceptView(harness.state, 'a');
    expect(initial).toMatchObject({
      mastery: 'unseen',
      masterySource: null,
      stage: 0,
      intervalDays: 0,
      dueAt: null,
      attemptCount: 0,
      lastAttemptAt: null,
      lastOutcome: null,
      needsReexplanation: false,
      unlocked: true,
      unmetPrerequisites: [],
    });

    harness.at = iso(t0);
    harness.attempt('a', 'recall', 'correct');
    let view = deriveConceptView(harness.state, 'a');
    expect(view).toMatchObject({
      mastery: 'reviewing',
      masterySource: null,
      stage: 1,
      intervalDays: 1,
      dueAt: iso(t0 + 1 * LEARNING_DAY_MS),
      attemptCount: 1,
      lastOutcome: 'correct',
    });

    harness.at = iso(t0 + 1 * LEARNING_DAY_MS);
    harness.attempt('a', 'explain', 'correct');
    view = deriveConceptView(harness.state, 'a');
    expect(view).toMatchObject({
      stage: 2,
      intervalDays: 3,
      dueAt: iso(t0 + 4 * LEARNING_DAY_MS),
    });

    harness.at = iso(t0 + 4 * LEARNING_DAY_MS);
    harness.attempt('a', 'code_reading', 'correct');
    view = deriveConceptView(harness.state, 'a');
    expect(view).toMatchObject({
      stage: 3,
      intervalDays: 7,
      dueAt: iso(t0 + 11 * LEARNING_DAY_MS),
      mastery: 'reviewing',
    });

    harness.at = iso(t0 + 11 * LEARNING_DAY_MS);
    harness.attempt('a', 'recall', 'correct');
    view = deriveConceptView(harness.state, 'a');
    expect(view).toMatchObject({
      mastery: 'mastered',
      masterySource: 'reviews',
      stage: 4,
      intervalDays: 21,
      dueAt: iso(t0 + 32 * LEARNING_DAY_MS),
    });

    harness.at = iso(t0 + 32 * LEARNING_DAY_MS);
    harness.attempt('a', 'recall', 'correct');
    view = deriveConceptView(harness.state, 'a');
    expect(view).toMatchObject({
      stage: 5,
      intervalDays: 60,
      dueAt: iso(t0 + 92 * LEARNING_DAY_MS),
    });
    harness.attempt('a', 'recall', 'correct');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({ stage: 5, intervalDays: 60 });
  });

  test('resets to immediate re-explanation on partial or incorrect attempts', () => {
    const harness = new Harness();
    harness.upsert('a');
    harness.at = iso(t0);
    harness.attempt('a', 'recall', 'correct');
    harness.attempt('a', 'recall', 'correct');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({ stage: 2, mastery: 'reviewing' });

    const partialAt = t0 + 5 * LEARNING_DAY_MS;
    harness.at = iso(partialAt);
    harness.attempt('a', 'explain', 'partial');
    const partialView = deriveConceptView(harness.state, 'a');
    expect(partialView).toMatchObject({
      mastery: 'learning',
      masterySource: null,
      stage: 0,
      intervalDays: 0,
      dueAt: iso(partialAt),
      needsReexplanation: true,
      attemptCount: 3,
      lastOutcome: 'partial',
      lastAttemptAt: iso(partialAt),
    });

    harness.at = iso(partialAt + 1000);
    harness.attempt('a', 'recall', 'correct');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({
      mastery: 'reviewing',
      stage: 1,
      needsReexplanation: false,
      intervalDays: 1,
    });
    const incorrectAt = partialAt + 2000;
    harness.at = iso(incorrectAt);
    harness.attempt('a', 'recall', 'incorrect');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({
      mastery: 'learning',
      stage: 0,
      dueAt: iso(incorrectAt),
      needsReexplanation: true,
      lastOutcome: 'incorrect',
    });
  });

  test('diagnostic success grants mastery and failure enters learning without unlocking', () => {
    const harness = new Harness();
    harness.upsert('a');
    harness.upsert('b');
    harness.prerequisites('b', ['a']);
    harness.at = iso(t0);
    harness.attempt('a', 'diagnostic', 'correct');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({
      mastery: 'mastered',
      masterySource: 'diagnostic',
      stage: 4,
      intervalDays: 21,
      dueAt: iso(t0 + 21 * LEARNING_DAY_MS),
      needsReexplanation: false,
      attemptCount: 1,
      lastOutcome: 'correct',
    });
    expect(deriveConceptView(harness.state, 'b')).toMatchObject({
      unlocked: true,
      unmetPrerequisites: [],
    });

    harness.at = iso(t0 + 21 * LEARNING_DAY_MS);
    harness.attempt('a', 'recall', 'correct');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({
      mastery: 'mastered',
      masterySource: 'diagnostic',
      stage: 5,
      intervalDays: 60,
    });

    harness.at = iso(t0 + 22 * LEARNING_DAY_MS);
    harness.attempt('a', 'recall', 'partial');
    expect(deriveConceptView(harness.state, 'a')).toMatchObject({
      mastery: 'learning',
      masterySource: null,
      stage: 0,
      intervalDays: 0,
      dueAt: iso(t0 + 22 * LEARNING_DAY_MS),
      needsReexplanation: true,
    });
    expect(deriveConceptView(harness.state, 'b')).toMatchObject({
      unlocked: false,
      unmetPrerequisites: ['a'],
    });

    const failureHarness = new Harness();
    failureHarness.upsert('x');
    failureHarness.upsert('y');
    failureHarness.prerequisites('y', ['x']);
    failureHarness.at = iso(t0);
    failureHarness.attempt('x', 'diagnostic', 'incorrect');
    const failed = deriveConceptView(failureHarness.state, 'x');
    expect(failed).toMatchObject({
      mastery: 'learning',
      masterySource: null,
      stage: 0,
      intervalDays: 0,
      dueAt: iso(t0),
      needsReexplanation: true,
    });
    expect(failureHarness.state.evidence.get('x')).toMatchObject({
      lastDiagnosticOutcome: 'incorrect',
      diagnosticMastered: false,
    });
    expect(deriveConceptView(failureHarness.state, 'y')).toMatchObject({
      unlocked: false,
      unmetPrerequisites: ['x'],
    });
  });

  test('exports the deterministic interval ladder and rejects invalid stages', () => {
    expect([0, 1, 2, 3, 4, 5].map(intervalDaysForStage)).toEqual([0, 1, 3, 7, 21, 60]);
    expect(intervalDaysForStage(4)).toBe(21);
    expect(() => intervalDaysForStage(-1)).toThrow(RangeError);
    expect(() => intervalDaysForStage(6)).toThrow(RangeError);
    expect(masteryForEvidence(deriveEvidence({ attemptCount: 0 }))).toBe('unseen');
    expect(masteryForEvidence(deriveEvidence({ attemptCount: 1, stage: 1 }))).toBe('reviewing');
    expect(
      masteryForEvidence(deriveEvidence({ attemptCount: 1, stage: 1, needsReexplanation: true })),
    ).toBe('learning');
  });
});

function deriveEvidence(overrides: {
  attemptCount: number;
  stage?: number;
  needsReexplanation?: boolean;
}): Parameters<typeof masteryForEvidence>[0] {
  return {
    attemptCount: overrides.attemptCount,
    lastAttemptAt: null,
    lastOutcome: null,
    stage: overrides.stage ?? 0,
    dueAt: null,
    needsReexplanation: overrides.needsReexplanation ?? false,
    masterySource: null,
    diagnosticMastered: false,
    lastDiagnosticOutcome: null,
  };
}

describe('frontier and daily plan', () => {
  test('prioritizes relearn, then review, then new while mixing topics', () => {
    const harness = new Harness();
    for (const id of ['r-js', 'r-math', 'rev-js', 'rev-math', 'new-js', 'new-math', 'locked']) {
      harness.upsert(id, { topic: id.endsWith('math') ? 'math' : 'js' });
    }
    harness.prerequisites('locked', ['r-js']);

    harness.at = iso(t0);
    harness.attempt('rev-js', 'recall', 'correct');
    harness.at = iso(t0 + 12 * 60 * 60 * 1000);
    harness.attempt('rev-math', 'recall', 'correct');
    harness.at = iso(t0 + 1 * LEARNING_DAY_MS);
    harness.attempt('r-js', 'recall', 'incorrect');
    harness.at = iso(t0 + 2 * LEARNING_DAY_MS);
    harness.attempt('r-math', 'recall', 'incorrect');

    const now = t0 + 2 * LEARNING_DAY_MS;
    const plan = computePlan(harness.state, now);
    expect(plan.items.map((item) => [item.position, item.conceptId, item.reason])).toEqual([
      [1, 'r-js', 'relearn'],
      [2, 'r-math', 'relearn'],
      [3, 'rev-js', 'review'],
      [4, 'rev-math', 'review'],
      [5, 'new-js', 'new'],
      [6, 'new-math', 'new'],
    ]);
    expect(plan.items.find((item) => item.conceptId === 'locked')).toBeUndefined();
    expect(plan.meta).toEqual({
      generatedAt: iso(now),
      limit: 20,
      totalEligible: 6,
      remaining: 0,
    });
  });

  test('bounds the plan and reports remaining eligible count', () => {
    const harness = new Harness();
    for (const id of ['r-js', 'r-math', 'rev-js', 'rev-math', 'new-js', 'new-math', 'locked']) {
      harness.upsert(id, { topic: id.endsWith('math') ? 'math' : 'js' });
    }
    harness.prerequisites('locked', ['r-js']);
    harness.at = iso(t0);
    harness.attempt('rev-js', 'recall', 'correct');
    harness.at = iso(t0 + 12 * 60 * 60 * 1000);
    harness.attempt('rev-math', 'recall', 'correct');
    harness.at = iso(t0 + LEARNING_DAY_MS);
    harness.attempt('r-js', 'recall', 'incorrect');
    harness.at = iso(t0 + 2 * LEARNING_DAY_MS);
    harness.attempt('r-math', 'recall', 'incorrect');

    const capped = computePlan(harness.state, t0 + 2 * LEARNING_DAY_MS, 3);
    expect(capped.items.map((item) => item.conceptId)).toEqual(['r-js', 'r-math', 'rev-js']);
    expect(capped.items.map((item) => item.position)).toEqual([1, 2, 3]);
    expect(capped.meta).toMatchObject({ limit: 3, totalEligible: 6, remaining: 3 });
    expect(() => computePlan(harness.state, t0, 0)).toThrow(RangeError);
    expect(() => computePlan(harness.state, t0, LEARNING_PLAN_MAX_LIMIT + 1)).toThrow(RangeError);
    expect(() => computePlan(harness.state, Number.NaN, 10)).toThrow(RangeError);
  });

  test('interleaves topics in turns and orders same-topic items by due time then id', () => {
    const harness = new Harness();
    for (const id of ['a1', 'a2', 'a3']) harness.upsert(id, { topic: 'alpha' });
    for (const id of ['b1', 'b2', 'b3']) harness.upsert(id, { topic: 'beta' });
    const interleaved = computePlan(harness.state, t0, 10);
    expect(interleaved.items.map((item) => item.conceptId)).toEqual([
      'a1',
      'b1',
      'a2',
      'b2',
      'a3',
      'b3',
    ]);

    const dueHarness = new Harness();
    dueHarness.upsert('z', { topic: 'same' });
    dueHarness.upsert('a', { topic: 'same' });
    dueHarness.at = iso(t0);
    dueHarness.attempt('z', 'recall', 'correct');
    dueHarness.at = iso(t0 + 12 * 60 * 60 * 1000);
    dueHarness.attempt('a', 'recall', 'correct');
    const reviews = computePlan(dueHarness.state, t0 + 2 * LEARNING_DAY_MS, 10);
    expect(reviews.items.map((item) => item.conceptId)).toEqual(['z', 'a']);
    expect(reviews.items.map((item) => item.dueAt)).toEqual([
      iso(t0 + LEARNING_DAY_MS),
      iso(t0 + 1.5 * LEARNING_DAY_MS),
    ]);
  });

  test('keeps locked frontier concepts out and includes unmet prerequisites for relearn', () => {
    const harness = new Harness();
    harness.upsert('a', { topic: 'foundation' });
    harness.upsert('b', { topic: 'advanced' });
    harness.prerequisites('b', ['a']);
    harness.at = iso(t0);
    harness.attempt('b', 'recall', 'partial');

    const plan = computePlan(harness.state, t0, 10);
    expect(plan.items).toHaveLength(2);
    expect(plan.items[0]).toMatchObject({
      conceptId: 'b',
      reason: 'relearn',
      mastery: 'learning',
      unmetPrerequisites: ['a'],
      dueAt: iso(t0),
    });
    expect(plan.items[1]).toMatchObject({
      conceptId: 'a',
      reason: 'new',
      unmetPrerequisites: [],
    });
    expect(deriveConceptViews(harness.state).map((view) => view.id)).toEqual(['a', 'b']);

    harness.at = iso(t0 + 1000);
    harness.attempt('b', 'recall', 'correct');
    const afterCorrect = computePlan(harness.state, t0 + 1000, 10);
    expect(afterCorrect.items.map((item) => item.conceptId)).toEqual(['a']);
    expect(deriveConceptView(harness.state, 'b')).toMatchObject({
      unlocked: false,
      unmetPrerequisites: ['a'],
      mastery: 'reviewing',
    });
  });

  test('unlocks a frontier concept only after every prerequisite is mastered', () => {
    const harness = new Harness();
    harness.upsert('a');
    harness.upsert('b');
    harness.upsert('c');
    harness.prerequisites('c', ['a', 'b']);
    expect(computePlan(harness.state, t0, 10).items.map((item) => item.conceptId)).toEqual([
      'a',
      'b',
    ]);
    harness.at = iso(t0);
    harness.attempt('a', 'diagnostic', 'correct');
    expect(computePlan(harness.state, t0, 10).items.map((item) => item.conceptId)).toEqual(['b']);
    harness.at = iso(t0 + 1000);
    harness.attempt('b', 'diagnostic', 'correct');
    expect(computePlan(harness.state, t0 + 1000, 10).items.map((item) => item.conceptId)).toEqual([
      'c',
    ]);
  });
});

describe('state replay and snapshots', () => {
  test('replays deterministically and does not mutate input state', () => {
    const harness = new Harness();
    harness.upsert('a', { title: 'Alpha' });
    harness.upsert('b');
    harness.prerequisites('b', ['a']);
    harness.at = iso(t0);
    harness.attempt('a', 'diagnostic', 'correct');
    harness.at = iso(t0 + 1000);
    harness.attempt('b', 'recall', 'partial');
    harness.at = iso(t0 + 2000);
    harness.upsert('a', { title: 'Alpha updated', topic: 'math' });

    const full = replayEvents(harness.records);
    let sequential = createInitialState();
    for (const record of harness.records) sequential = reduceEvent(sequential, record);
    expect(serializeState(full)).toEqual(serializeState(sequential));
    expect(deriveConceptViews(full)).toEqual(deriveConceptViews(sequential));
    expect(computePlan(full, t0 + 2000)).toEqual(computePlan(sequential, t0 + 2000));

    const before = serializeState(harness.state);
    reduceEvent(harness.state, harness.records[0]!);
    expect(serializeState(harness.state)).toEqual(before);

    const base = replayEvents(harness.records.slice(0, 2));
    const resumed = replayEvents(harness.records.slice(2), base);
    expect(serializeState(resumed)).toEqual(serializeState(full));

    const serialized = serializeState(full);
    const parsed = parseSerializedLearningState(serialized);
    expect(parsed).not.toBeNull();
    if (!parsed) return;
    const restored = restoreState(parsed);
    expect(serializeState(restored)).toEqual(serialized);
    expect(deriveConceptViews(restored)).toEqual(deriveConceptViews(full));
    expect(computePlan(restored, t0 + 2000)).toEqual(computePlan(full, t0 + 2000));
  });

  test('updates concept fields without losing prerequisites or evidence', () => {
    const harness = new Harness();
    harness.upsert('a');
    harness.upsert('b');
    harness.prerequisites('b', ['a']);
    harness.at = iso(t0);
    harness.attempt('b', 'recall', 'correct');
    harness.at = iso(t0 + 1000);
    harness.upsert('b', { title: 'Beta', description: 'New description', topic: 'advanced' });
    expect(deriveConceptView(harness.state, 'b')).toMatchObject({
      title: 'Beta',
      description: 'New description',
      topic: 'advanced',
      mastery: 'reviewing',
      prerequisites: ['a'],
      stage: 1,
    });
  });

  test('rejects malformed serialized snapshots', () => {
    const valid = serializeState(restoreState(parseSerializedLearningState({ concepts: [] })!));
    expect(parseSerializedLearningState({ concepts: [] })).toEqual({ concepts: [] });
    expect(parseSerializedLearningState(valid)).toEqual({ concepts: [] });
    expect(parseSerializedLearningState(null)).toBeNull();
    expect(parseSerializedLearningState({ concepts: [{ id: 'a' }] })).toBeNull();
    expect(parseSerializedLearningState({ concepts: [], extra: true })).toEqual({
      concepts: [],
    });
  });
});

describe('program apply validation and reduction', () => {
  const document = {
    schemaVersion: 1 as const,
    program: 'frontend-interview',
    concepts: [
      {
        id: 'scope',
        title: 'Lexical scope',
        description: 'Explain bindings.',
        topic: 'javascript',
        prerequisites: [],
      },
      {
        id: 'closures',
        title: 'Closures',
        prerequisites: ['scope'],
      },
    ],
  };

  test('builds one normalized program.applied event with canonical digest', () => {
    const event = validateProgramIntent(createInitialState(), {
      kind: 'applyProgram',
      document: {
        ...document,
        concepts: [
          { id: 'closures', title: 'Closures', prerequisites: ['scope'] },
          {
            id: 'scope',
            title: 'Lexical scope',
            description: 'Explain bindings.',
            topic: 'javascript',
            prerequisites: [],
          },
        ],
      },
    });
    expect(event).toEqual({
      type: 'program.applied',
      payload: {
        program: 'frontend-interview',
        digest: programDocumentDigest({
          schemaVersion: 1,
          program: 'frontend-interview',
          concepts: [
            { id: 'closures', title: 'Closures', topic: 'general', prerequisites: ['scope'] },
            {
              id: 'scope',
              title: 'Lexical scope',
              description: 'Explain bindings.',
              topic: 'javascript',
              prerequisites: [],
            },
          ],
        }),
        concepts: [
          { id: 'closures', title: 'Closures', topic: 'general', prerequisites: ['scope'] },
          {
            id: 'scope',
            title: 'Lexical scope',
            description: 'Explain bindings.',
            topic: 'javascript',
            prerequisites: [],
          },
        ],
      },
    });
  });

  test('maps program document diagnostics to structured refusals', () => {
    const cycleDocument = {
      schemaVersion: 1,
      program: 'cycle',
      concepts: [
        { id: 'a', title: 'A', prerequisites: ['b'] },
        { id: 'b', title: 'B', prerequisites: ['a'] },
      ],
    };
    expectDomainError(
      () =>
        validateProgramIntent(createInitialState(), {
          kind: 'applyProgram',
          document: cycleDocument,
        }),
      'conflict',
      'learning.prerequisite_cycle',
    );
    expectDomainError(
      () =>
        validateProgramIntent(createInitialState(), {
          kind: 'applyProgram',
          document: {
            schemaVersion: 1,
            program: 'missing',
            concepts: [{ id: 'a', title: 'A', prerequisites: ['missing'] }],
          },
        }),
      'not_found',
      'learning.prerequisite_missing',
    );
    expectDomainError(
      () =>
        validateProgramIntent(createInitialState(), {
          kind: 'applyProgram',
          document: {
            schemaVersion: 1,
            program: 'evidence',
            concepts: [{ id: 'a', title: 'A', attempts: [] }],
          },
        }),
      'invalid_request',
      'learning.invalid_program',
    );
    expectDomainError(
      () =>
        validateProgramIntent(createInitialState(), {
          kind: 'applyProgram',
          document: {
            schemaVersion: 1,
            program: 'duplicate',
            concepts: [
              { id: 'a', title: 'A' },
              { id: 'a', title: 'B' },
            ],
          },
        }),
      'invalid_request',
      'learning.invalid_program',
    );
    expectDomainError(
      () => validateProgramIntent(createInitialState(), { kind: 'nope' }),
      'invalid_request',
      'learning.invalid_input',
    );

    const overflow = createInitialState();
    for (let index = 0; index < 1024; index += 1) {
      const id = `c${index}`;
      overflow.concepts.set(id, {
        id,
        title: id,
        topic: 'general',
        prerequisites: [],
        createdAt: iso(t0),
        updatedAt: iso(t0),
      });
    }
    expectDomainError(
      () =>
        validateProgramIntent(overflow, {
          kind: 'applyProgram',
          document: {
            schemaVersion: 1,
            program: 'overflow',
            concepts: [{ id: 'new', title: 'New' }],
          },
        }),
      'rejected',
      'learning.concepts_limit',
    );
  });

  test('applies concepts and prerequisites atomically while preserving evidence and unlisted state', () => {
    const harness = new Harness();
    harness.upsert('scope', { title: 'Old scope', topic: 'general' });
    harness.upsert('unlisted', { title: 'Unlisted' });
    harness.upsert('closures', { title: 'Old closures' });
    harness.prerequisites('closures', ['unlisted']);
    harness.at = iso(t0 + 500);
    harness.attempt('scope', 'diagnostic', 'correct');
    const beforeEvidence = harness.state.evidence.get('scope');
    const beforeUnlisted = harness.state.concepts.get('unlisted');
    const beforeUnlistedEvidence = harness.state.evidence.get('unlisted');
    const event = validateProgramIntent(harness.state, {
      kind: 'applyProgram',
      document,
    });
    const beforeApplyState = serializeState(harness.state);
    const afterState = reduceEvent(harness.state, {
      ...event,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      seq: 99,
      recordedAt: iso(t0 + 1000),
    });
    expect(serializeState(harness.state)).toEqual(beforeApplyState);
    expect(deriveConceptView(afterState, 'scope')).toMatchObject({
      title: 'Lexical scope',
      description: 'Explain bindings.',
      topic: 'javascript',
      mastery: 'mastered',
      masterySource: 'diagnostic',
      prerequisites: [],
    });
    expect(afterState.evidence.get('scope')).toEqual(beforeEvidence);
    expect(deriveConceptView(afterState, 'closures')).toMatchObject({
      title: 'Closures',
      topic: 'general',
      prerequisites: ['scope'],
      mastery: 'unseen',
    });
    expect(afterState.concepts.get('unlisted')).toEqual(beforeUnlisted);
    expect(afterState.evidence.get('unlisted')).toEqual(beforeUnlistedEvidence);
  });

  test('keeps concept state and evidence unchanged for an identical reapply', () => {
    const harness = new Harness();
    const first = validateProgramIntent(harness.state, { kind: 'applyProgram', document });
    harness.apply(first);
    const before = serializeState(harness.state);
    const second = validateProgramIntent(harness.state, { kind: 'applyProgram', document });
    const after = reduceEvent(harness.state, {
      ...second,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      seq: 2,
      recordedAt: iso(t0 + 1000),
    });
    expect(serializeState(after)).toEqual(before);
    expect(harness.records).toHaveLength(1);
  });

  test('rejects malformed or tampered program.applied journal events', () => {
    const event = validateProgramIntent(createInitialState(), {
      kind: 'applyProgram',
      document,
    });
    const base = {
      ...event,
      schemaVersion: LEARNING_SCHEMA_VERSION,
      seq: 1,
      recordedAt: iso(t0),
    } as LearningJournalRecord;
    expect(() =>
      reduceEvent(createInitialState(), {
        ...base,
        payload: { ...base.payload, digest: 'f'.repeat(64) },
      } as LearningJournalRecord),
    ).toThrow(/mismatched digest/);
    expect(() =>
      reduceEvent(createInitialState(), {
        ...base,
        payload: { ...base.payload, program: 'Bad' },
      } as LearningJournalRecord),
    ).toThrow(/invalid/);
  });
});
