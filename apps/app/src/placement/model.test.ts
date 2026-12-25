// New file (not derived from Paseo): tests for the app-local diagnostic placement view model.

import { LEARNING_SELF_EXPLANATION_MAX_LENGTH } from '@ophinion/protocol/learning/descriptor';
import type {
  AttemptInput,
  AttemptOutcome,
  LearningConceptView,
  LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import { makeObservable, observableRef, runInAction } from 'mobx';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { PracticeWriteError, type PracticeConnection } from '../practice/connection.js';
import {
  CONCEPT_UNAVAILABLE_ERROR,
  EXPLANATION_TOO_LONG_ERROR,
  MISSING_ASSESSMENT_ERROR,
  NOT_READY_ERROR,
  PLACEMENT_REFUSED_MESSAGE,
  PlacementModel,
  REFRESH_FAILED_MESSAGE,
  UNCERTAIN_NOT_RECORDED_MESSAGE,
  UNCERTAIN_PLACEMENT_MESSAGE,
} from './model.js';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

// Promise.withResolvers exists at runtime on supported Node versions; ES2023 lib types omit it.
const promiseApi = Promise as unknown as {
  withResolvers(): Deferred;
};

function deferred(): Deferred {
  return promiseApi.withResolvers();
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

class FakeConnection {
  status: PracticeConnection['status'] = 'disconnected';
  error: string | null = null;
  graph: readonly LearningConceptView[] = [];
  plan: readonly LearningPlanItem[] = [];

  connect = vi.fn<(endpoint: string, token: string) => void>(() => {
    runInAction(() => {
      this.status = 'connecting';
    });
  });
  disconnect = vi.fn<() => void>(() => {
    runInAction(() => {
      this.status = 'disconnected';
    });
  });
  dispose = vi.fn<() => void>(() => {});
  refresh = vi.fn<() => Promise<void>>(() => Promise.resolve());
  recordAttempt = vi.fn<(attempt: AttemptInput) => Promise<void>>(() => Promise.resolve());

  constructor() {
    makeObservable(this, {
      status: observableRef,
      error: observableRef,
      graph: observableRef,
      plan: observableRef,
    });
  }
}

const models: PlacementModel[] = [];

function makeModel(): { readonly fake: FakeConnection; readonly model: PlacementModel } {
  const fake = new FakeConnection();
  const model = new PlacementModel(fake as unknown as PracticeConnection);
  models.push(model);
  return { fake, model };
}

async function readyModel(
  graph: readonly LearningConceptView[] = [],
  plan: readonly LearningPlanItem[] = [],
): Promise<{ readonly fake: FakeConnection; readonly model: PlacementModel }> {
  const { fake, model } = makeModel();
  runInAction(() => {
    fake.graph = graph;
    fake.plan = plan;
  });
  model.start();
  runInAction(() => {
    fake.status = 'ready';
  });
  await model.refresh();
  return { fake, model };
}

function concept(id: string, overrides: Partial<LearningConceptView> = {}): LearningConceptView {
  return {
    id,
    title: `Concept ${id}`,
    description: `Reference ${id}`,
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
    ...overrides,
  };
}

function masteredByDiagnostic(
  overrides: Partial<LearningConceptView> = {},
): Partial<LearningConceptView> {
  return {
    mastery: 'mastered',
    masterySource: 'diagnostic',
    attemptCount: 1,
    lastAttemptAt: '2026-12-25T10:00:00.000Z',
    lastOutcome: 'correct',
    ...overrides,
  };
}

function failedAssessment(outcome: AttemptOutcome): Partial<LearningConceptView> {
  return {
    mastery: 'learning',
    masterySource: null,
    needsReexplanation: true,
    attemptCount: 1,
    lastAttemptAt: '2026-12-25T10:00:00.000Z',
    lastOutcome: outcome,
  };
}

function planItem(
  conceptId: string,
  position: number,
  overrides: Partial<LearningPlanItem> = {},
): LearningPlanItem {
  return {
    position,
    conceptId,
    title: `Concept ${conceptId}`,
    topic: 'general',
    reason: 'new',
    mastery: 'unseen',
    dueAt: null,
    unmetPrerequisites: [],
    ...overrides,
  };
}

function recordedAttempt(fake: FakeConnection, index = 0): AttemptInput {
  const call = fake.recordAttempt.mock.calls[index];
  if (call === undefined) throw new Error('Expected recordAttempt to be called.');
  return call[0];
}

afterEach(() => {
  for (const model of models) model.dispose();
  models.length = 0;
});

describe('PlacementModel snapshots and concept list', () => {
  test('keeps the constructor pure and starts once when already ready', async () => {
    const fake = new FakeConnection();
    runInAction(() => {
      fake.graph = [concept('a')];
      fake.status = 'ready';
    });
    const model = new PlacementModel(fake as unknown as PracticeConnection);
    models.push(model);

    expect(fake.refresh).not.toHaveBeenCalled();
    expect(model.snapshot).toBe('loading');

    model.start();
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.hasConcepts).toBe(true);
    expect(model.emptyGraph).toBe(false);
    expect(model.concepts.map((entry) => entry.id)).toEqual(['a']);

    model.start();
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    expect(model.snapshot).toBe('ready');
  });

  test('distinguishes disconnected, loading, failed and confirmed empty snapshots', async () => {
    const fake = new FakeConnection();
    const model = new PlacementModel(fake as unknown as PracticeConnection);
    models.push(model);
    model.start();

    expect(model.snapshot).toBe('disconnected');
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(false);
    expect(model.concepts).toEqual([]);
    expect(model.conceptGroups).toEqual([]);
    expect(model.plan).toEqual([]);
    expect(model.selectConcept('a')).toBe(false);

    runInAction(() => {
      fake.status = 'connecting';
    });
    expect(model.snapshot).toBe('loading');

    runInAction(() => {
      fake.graph = [concept('a')];
      fake.plan = [planItem('a', 1)];
      fake.error = 'Authentication failed.';
      fake.status = 'error';
    });
    expect(model.snapshot).toBe('failed');
    expect(model.snapshotError).toBe('Authentication failed.');
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(false);
    expect(model.concepts).toEqual([]);
    expect(model.conceptGroups).toEqual([]);
    expect(model.plan).toEqual([]);

    const pending = deferred();
    fake.refresh.mockImplementationOnce(() => pending.promise);
    runInAction(() => {
      fake.graph = [];
      fake.plan = [];
      fake.error = null;
      fake.status = 'ready';
    });
    expect(model.snapshot).toBe('loading');
    expect(model.refreshing).toBe(true);
    expect(model.graphFresh).toBe(false);
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    pending.resolve();
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshing).toBe(false);
    expect(model.graphFresh).toBe(true);
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(true);
    expect(model.concepts).toEqual([]);
    expect(model.conceptGroups).toEqual([]);
  });

  test('groups confirmed concepts by topic with mastery and sorts them stably', async () => {
    const { model } = await readyModel(
      [
        concept('z', { title: 'Zebra', topic: 'zoology', mastery: 'mastered' }),
        concept('b', { title: 'Beta', topic: 'algorithms', mastery: 'learning' }),
        concept('a', { title: 'Alpha', topic: 'algorithms', mastery: 'unseen' }),
      ],
      [planItem('a', 1), planItem('b', 2)],
    );

    expect(model.conceptGroups.map((group) => group.topic)).toEqual(['algorithms', 'zoology']);
    expect(model.conceptGroups[0]?.concepts.map((entry) => entry.title)).toEqual(['Alpha', 'Beta']);
    expect(model.conceptGroups[0]?.concepts.map((entry) => entry.mastery)).toEqual([
      'unseen',
      'learning',
    ]);
    expect(model.conceptGroups[1]?.concepts[0]?.mastery).toBe('mastered');
    expect(model.concepts.map((entry) => entry.title)).toEqual(['Alpha', 'Beta', 'Zebra']);
    expect(model.plan.map((item) => item.conceptId)).toEqual(['a', 'b']);
  });

  test('reports a failed initial load without inventing concepts and retries reads', async () => {
    const fake = new FakeConnection();
    fake.refresh.mockRejectedValueOnce(new Error('Graph read failed.'));
    const model = new PlacementModel(fake as unknown as PracticeConnection);
    models.push(model);
    model.start();
    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.snapshot).toBe('failed');
    expect(model.refreshError).toBe('Graph read failed.');
    expect(model.snapshotError).toBe('Graph read failed.');
    expect(model.concepts).toEqual([]);
    expect(model.emptyGraph).toBe(false);
    expect(model.hasConcepts).toBe(false);
    expect(model.selectConcept('a')).toBe(false);

    await model.retryRefresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBeNull();
    expect(model.emptyGraph).toBe(true);
    expect(model.concepts).toEqual([]);
  });

  test('preserves the confirmed graph on a refresh failure and retries only reads', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.refresh.mockRejectedValueOnce(new Error('Refresh failed.'));
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Refresh failed.');
    expect(model.graphFresh).toBe(false);
    expect(model.concepts.map((entry) => entry.id)).toEqual(['a']);
    expect(model.selectConcept('a')).toBe(false);

    fake.refresh.mockRejectedValueOnce(new Error(''));
    await model.retryRefresh();
    expect(model.refreshError).toBe(REFRESH_FAILED_MESSAGE);

    await model.retryRefresh();
    expect(model.refreshError).toBeNull();
    expect(model.graphFresh).toBe(true);
    expect(model.selectConcept('a')).toBe(true);
  });

  test('ignores stale refresh results after shared connection reconnect generations', async () => {
    const fake = new FakeConnection();
    const pending: Deferred[] = [];
    fake.refresh.mockImplementation(() => {
      const next = deferred();
      pending.push(next);
      return next.promise;
    });
    const model = new PlacementModel(fake as unknown as PracticeConnection);
    models.push(model);
    model.start();
    runInAction(() => {
      fake.status = 'ready';
    });
    expect(pending).toHaveLength(1);
    const first = model.refresh();

    runInAction(() => {
      fake.status = 'reconnecting';
    });
    expect(model.snapshot).toBe('loading');
    runInAction(() => {
      fake.status = 'ready';
    });
    expect(pending).toHaveLength(2);
    const second = model.refresh();
    const fresh = pending[1];
    const stale = pending[0];
    if (fresh === undefined || stale === undefined) throw new Error('Expected two refreshes.');
    fresh.reject(new Error('Fresh read failed.'));
    await second;
    expect(model.snapshot).toBe('failed');
    expect(model.refreshError).toBe('Fresh read failed.');

    stale.resolve();
    await first;
    expect(model.snapshot).toBe('failed');
    expect(model.refreshError).toBe('Fresh read failed.');
  });
});

describe('PlacementModel selection and reference', () => {
  test('pins a concept without recording an attempt and keeps drafts across graph updates', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    const refreshes = fake.refresh.mock.calls.length;
    expect(model.selectConcept('missing')).toBe(false);
    expect(model.selectConcept('a')).toBe(true);
    expect(model.selected?.id).toBe('a');
    expect(model.selected?.title).toBe('Concept a');
    expect(model.selected?.reference).toBe('Reference a');
    expect(model.stage).toBe('diagnose');
    expect(model.referenceRevealed).toBe(false);
    expect(model.outcome).toBeNull();
    expect(model.draft).toBe('');
    expect(fake.recordAttempt).not.toHaveBeenCalled();
    expect(fake.refresh).toHaveBeenCalledTimes(refreshes);

    model.updateDraft('first draft');
    model.setOutcome('partial');
    model.revealReference();
    runInAction(() => {
      fake.graph = [
        concept('b'),
        concept('a', { title: 'Renamed concept', description: 'Changed reference' }),
      ];
    });
    expect(model.selected?.id).toBe('a');
    expect(model.selected?.title).toBe('Concept a');
    expect(model.draft).toBe('first draft');
    expect(model.outcome).toBe('partial');
    expect(model.referenceRevealed).toBe(true);
    expect(model.eligibilityChanged).toBe(false);
    expect(model.selectConcept('b')).toBe(false);
    expect(model.selected?.id).toBe('a');
    expect(model.draft).toBe('first draft');
  });

  test('reveals the reference without recording an attempt and identifies a missing reference', async () => {
    const { fake, model } = await readyModel(
      [
        concept('a', { description: '  Compare and contrast.  ' }),
        concept('b', { description: '  ' }),
      ],
      [planItem('a', 1), planItem('b', 2)],
    );

    expect(model.selectConcept('a')).toBe(true);
    expect(model.reference).toBe('Compare and contrast.');
    expect(model.referenceMissing).toBe(false);
    expect(model.referenceRevealed).toBe(false);
    model.updateDraft('answer');
    model.revealReference();
    expect(model.referenceRevealed).toBe(true);
    expect(model.draft).toBe('answer');
    expect(model.stage).toBe('diagnose');
    model.updateDraft('still editable');
    expect(model.draft).toBe('still editable');
    model.revealReference();
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    expect(model.backToConcepts()).toBe(true);
    expect(model.selectConcept('b')).toBe(true);
    expect(model.reference).toBeNull();
    expect(model.referenceMissing).toBe(true);
    expect(model.referenceRevealed).toBe(false);
    model.revealReference();
    expect(model.referenceRevealed).toBe(true);
    expect(model.referenceMissing).toBe(true);
    model.updateDraft('editable while missing');
    expect(model.draft).toBe('editable while missing');
    expect(fake.recordAttempt).not.toHaveBeenCalled();
  });
});

describe('PlacementModel validation and diagnostic attempts', () => {
  test('requires an explicit assessment and bounds the optional explanation', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    expect(model.selectConcept('a')).toBe(true);
    model.updateDraft('   ');

    await model.submitAttempt();
    expect(model.outcomeError).toBe(MISSING_ASSESSMENT_ERROR);
    expect(model.draftError).toBeNull();
    expect(model.draft).toBe('   ');
    expect(model.stage).toBe('diagnose');
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.setOutcome('partial');
    expect(model.outcomeError).toBeNull();
    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(recordedAttempt(fake)).not.toHaveProperty('selfExplanation');

    expect(model.backToConcepts()).toBe(true);
    expect(model.selectConcept('a')).toBe(true);
    model.updateDraft('x'.repeat(LEARNING_SELF_EXPLANATION_MAX_LENGTH + 1));
    model.setOutcome('correct');
    await model.submitAttempt();
    expect(model.draftError).toBe(EXPLANATION_TOO_LONG_ERROR);
    expect(model.outcomeError).toBeNull();
    expect(model.stage).toBe('diagnose');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('records one correct diagnostic attempt and shows diagnostic mastery only after refresh', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    expect(model.selectConcept('a')).toBe(true);
    model.updateDraft('Because pointers.');
    model.revealReference();
    model.setOutcome('correct');
    const refresh = deferred();
    fake.refresh.mockImplementationOnce(() => refresh.promise);

    const submitted = model.submitAttempt();
    expect(model.stage).toBe('pending');
    expect(model.pending).toBe(true);
    expect(model.attemptAccepted).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    const attempt = recordedAttempt(fake);
    expect(attempt).toEqual({
      conceptId: 'a',
      mode: 'diagnostic',
      outcome: 'correct',
      sessionId: expect.any(String),
      selfExplanation: 'Because pointers.',
    });
    expect(attempt).not.toHaveProperty('answeredAt');
    expect(attempt.sessionId?.length).toBeGreaterThan(0);

    await flush();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.refreshing).toBe(true);
    expect(model.graphFresh).toBe(false);
    expect(model.currentConcept?.mastery).toBe('unseen');

    runInAction(() => {
      fake.graph = [concept('a', masteredByDiagnostic())];
    });
    refresh.resolve();
    await submitted;
    expect(model.snapshot).toBe('ready');
    expect(model.graphFresh).toBe(true);
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.currentConcept?.mastery).toBe('mastered');
    expect(model.currentConcept?.masterySource).toBe('diagnostic');
    expect(model.currentConcept?.needsReexplanation).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.diagnoseAnother()).toBe(true);
    expect(model.stage).toBe('list');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test.each<AttemptOutcome>(['partial', 'incorrect'])(
    'records a %s diagnostic attempt and shows learning with re-explanation after refresh',
    async (outcome) => {
      const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
      expect(model.selectConcept('a')).toBe(true);
      model.setOutcome(outcome);

      await model.submitAttempt();
      expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
      const attempt = recordedAttempt(fake);
      expect(attempt).toEqual({
        conceptId: 'a',
        mode: 'diagnostic',
        outcome,
        sessionId: expect.any(String),
      });
      expect(attempt).not.toHaveProperty('selfExplanation');
      expect(attempt).not.toHaveProperty('answeredAt');
      expect(model.stage).toBe('confirmed');
      expect(model.attemptAccepted).toBe(true);

      runInAction(() => {
        fake.graph = [concept('a', failedAssessment(outcome))];
      });
      await model.retryRefresh();
      expect(model.graphFresh).toBe(true);
      expect(model.currentConcept?.mastery).toBe('learning');
      expect(model.currentConcept?.needsReexplanation).toBe(true);
      expect(model.currentConcept?.masterySource).toBeNull();
      expect(model.currentConcept?.lastOutcome).toBe(outcome);
      expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    },
  );

  test('disables duplicate submissions synchronously and never submits automatically', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    const record = deferred();
    const refresh = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    model.selectConcept('a');
    model.updateDraft('answer');
    model.setOutcome('correct');

    const first = model.submitAttempt();
    expect(model.stage).toBe('pending');
    expect(model.pending).toBe(true);
    expect(model.writeInFlight).toBe(true);
    const duplicate = model.submitAttempt();
    expect(duplicate).toBe(first);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    model.updateDraft('changed');
    model.setOutcome('incorrect');
    model.revealReference();
    expect(model.backToConcepts()).toBe(false);
    expect(model.diagnoseAnother()).toBe(false);
    expect(model.selectConcept('b')).toBe(false);
    expect(model.draft).toBe('answer');
    expect(model.outcome).toBe('correct');
    expect(model.referenceRevealed).toBe(false);
    expect(model.selected?.id).toBe('a');
    expect(model.stage).toBe('pending');

    record.resolve();
    await flush();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.refreshing).toBe(true);
    expect(model.graphFresh).toBe(false);
    expect(model.diagnoseAnother()).toBe(false);

    runInAction(() => {
      fake.graph = [concept('a', masteredByDiagnostic()), concept('b')];
    });
    refresh.resolve();
    await first;
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.graphFresh).toBe(true);
    expect(model.currentConcept?.mastery).toBe('mastered');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.stage).toBe('confirmed');
    expect(model.selected?.id).toBe('a');
  });

  test('preserves drafts on refusal and allows an explicit retry with a safe error', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Placement refused by daemon.', 'refused'),
    );
    model.selectConcept('a');
    model.updateDraft('original answer');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('refused');
    expect(model.saveError).toBe('Placement refused by daemon.');
    expect(model.draft).toBe('original answer');
    expect(model.outcome).toBe('correct');
    expect(model.attemptAccepted).toBe(false);
    expect(model.pending).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    model.updateDraft('revised answer');
    expect(model.stage).toBe('diagnose');
    expect(model.saveError).toBeNull();
    expect(model.draft).toBe('revised answer');
    expect(model.outcome).toBe('correct');

    fake.recordAttempt.mockRejectedValueOnce(new Error('secret token=abc'));
    await model.submitAttempt();
    expect(model.stage).toBe('refused');
    expect(model.saveError).toBe(PLACEMENT_REFUSED_MESSAGE);
    expect(model.saveError).not.toContain('secret');
    expect(model.draft).toBe('revised answer');

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(3);
    expect(recordedAttempt(fake, 0).selfExplanation).toBe('original answer');
    expect(recordedAttempt(fake, 1).selfExplanation).toBe('revised answer');
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
  });

  test('maps invalid-input and missing-concept refusals to stable placement messages', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Rejected with secret token=abc', 'refused', {
        domainCode: 'learning.invalid_input',
      }),
    );
    model.selectConcept('a');
    model.updateDraft('kept');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('refused');
    expect(model.saveError).toBe(PLACEMENT_REFUSED_MESSAGE);
    expect(model.saveError).not.toContain('secret');
    expect(model.draft).toBe('kept');

    const refreshes = fake.refresh.mock.calls.length;
    fake.refresh.mockImplementationOnce(async () => {
      runInAction(() => {
        fake.graph = [];
      });
    });
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Concept missing.', 'refused', {
        domainCode: 'learning.concept_missing',
      }),
    );

    await model.submitAttempt();
    expect(model.stage).toBe('refused');
    expect(model.saveError).toBe(CONCEPT_UNAVAILABLE_ERROR);
    expect(model.eligibilityChanged).toBe(true);
    expect(model.selected?.id).toBe('a');
    expect(model.draft).toBe('kept');
    expect(fake.refresh).toHaveBeenCalledTimes(refreshes + 1);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(2);

    expect(model.backToConcepts()).toBe(true);
    expect(model.stage).toBe('list');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(2);
  });

  test('clears a stale missing-concept refusal when refreshed graph still has the concept', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Concept missing.', 'refused', {
        domainCode: 'learning.concept_missing',
      }),
    );
    model.selectConcept('a');
    model.updateDraft('kept');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('diagnose');
    expect(model.saveError).toBeNull();
    expect(model.draft).toBe('kept');
    expect(model.eligibilityChanged).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('refuses to write when the snapshot is stale and retries only reads', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    model.selectConcept('a');
    model.setOutcome('correct');
    fake.refresh.mockRejectedValueOnce(new Error('Plan read failed.'));
    await model.refresh();
    expect(model.graphFresh).toBe(false);
    expect(model.saveError).toBeNull();

    await model.submitAttempt();
    expect(model.saveError).toBe(NOT_READY_ERROR);
    expect(model.stage).toBe('diagnose');
    expect(model.selected?.id).toBe('a');
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    await model.retryRefresh();
    expect(model.graphFresh).toBe(true);
    expect(model.saveError).toBeNull();
    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.stage).toBe('confirmed');
  });

  test('preserves the draft without submitting when the pinned concept disappears', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    model.selectConcept('a');
    model.updateDraft('kept draft');
    model.revealReference();
    model.setOutcome('partial');

    runInAction(() => {
      fake.graph = [concept('b')];
    });
    expect(model.eligibilityChanged).toBe(true);
    expect(model.selected?.id).toBe('a');
    expect(model.selected?.title).toBe('Concept a');
    expect(model.draft).toBe('kept draft');
    expect(model.outcome).toBe('partial');
    expect(model.stage).toBe('diagnose');

    await model.submitAttempt();
    expect(model.saveError).toBe(CONCEPT_UNAVAILABLE_ERROR);
    expect(model.stage).toBe('diagnose');
    expect(model.selected?.id).toBe('a');
    expect(model.draft).toBe('kept draft');
    expect(model.outcome).toBe('partial');
    expect(model.pending).toBe(false);
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.updateDraft('edited draft');
    expect(model.eligibilityChanged).toBe(true);
    await model.submitAttempt();
    expect(model.saveError).toBe(CONCEPT_UNAVAILABLE_ERROR);
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    expect(model.backToConcepts()).toBe(true);
    expect(model.stage).toBe('list');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.eligibilityChanged).toBe(false);
    expect(model.selectConcept('a')).toBe(false);
    expect(model.selectConcept('b')).toBe(true);
    expect(fake.recordAttempt).not.toHaveBeenCalled();
  });
});

describe('PlacementModel uncertain acknowledgement and reconciliation', () => {
  test('reconciles a lost acknowledgement to confirmed without resubmitting', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const refresh = deferred();
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Outcome unknown.', 'uncertain'),
    );
    model.selectConcept('a');
    model.updateDraft('unsure answer');
    model.setOutcome('correct');
    const submitted = model.submitAttempt();
    await flush();

    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.pending).toBe(false);
    expect(model.writeInFlight).toBe(false);
    expect(model.attemptAccepted).toBe(false);
    expect(model.saveError).toBe('Outcome unknown.');
    expect(model.draft).toBe('unsure answer');
    expect(model.outcome).toBe('correct');
    expect(model.selected?.id).toBe('a');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);
    expect(model.refreshing).toBe(true);
    expect(model.graphFresh).toBe(false);

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.backToConcepts()).toBe(false);
    model.updateDraft('changed');
    model.setOutcome('incorrect');
    model.revealReference();
    expect(model.draft).toBe('unsure answer');
    expect(model.outcome).toBe('correct');
    expect(model.referenceRevealed).toBe(false);

    runInAction(() => {
      fake.graph = [concept('a', masteredByDiagnostic())];
    });
    refresh.resolve();
    await submitted;
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.attemptUncertain).toBe(false);
    expect(model.graphFresh).toBe(true);
    expect(model.saveError).toBeNull();
    expect(model.currentConcept?.mastery).toBe('mastered');
    expect(model.currentConcept?.masterySource).toBe('diagnostic');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.stage).toBe('confirmed');
  });

  test('allows an explicit retry only after refresh shows the attempt was not recorded', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Outcome unknown.', 'uncertain'),
    );
    model.selectConcept('a');
    model.updateDraft('answer');
    model.setOutcome('partial');

    await model.submitAttempt();
    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.uncertainReconciled).toBe(true);
    expect(model.saveError).toBe(UNCERTAIN_NOT_RECORDED_MESSAGE);
    expect(model.graphFresh).toBe(true);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    await flush();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    const retry = model.submitAttempt();
    expect(model.stage).toBe('pending');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(2);
    const attempt = recordedAttempt(fake, 1);
    expect(attempt.outcome).toBe('partial');
    expect(attempt.selfExplanation).toBe('answer');
    expect(attempt.sessionId).toBe(recordedAttempt(fake, 0).sessionId);

    runInAction(() => {
      fake.graph = [concept('a', failedAssessment('partial'))];
    });
    await retry;
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.currentConcept?.needsReexplanation).toBe(true);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(2);
  });

  test('blocks retry and return when the recovery refresh fails and retries reads only', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Outcome unknown.', 'uncertain'),
    );
    fake.refresh.mockRejectedValueOnce(new Error('Recovery read failed.'));
    model.selectConcept('a');
    model.updateDraft('answer');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.saveError).toBe('Outcome unknown.');
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Recovery read failed.');
    expect(model.graphFresh).toBe(false);
    expect(model.uncertainReconciled).toBe(false);
    expect(model.draft).toBe('answer');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);

    expect(model.backToConcepts()).toBe(false);
    await model.submitAttempt();
    expect(model.stage).toBe('uncertain');
    expect(model.selected?.id).toBe('a');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    fake.refresh.mockRejectedValueOnce(new Error('Still failing.'));
    await model.retryRefresh();
    expect(model.refreshError).toBe('Still failing.');
    expect(model.stage).toBe('uncertain');
    expect(model.backToConcepts()).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    runInAction(() => {
      fake.graph = [concept('a', masteredByDiagnostic())];
    });
    await model.retryRefresh();
    expect(model.refreshError).toBeNull();
    expect(model.graphFresh).toBe(true);
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.attemptUncertain).toBe(false);
    expect(model.currentConcept?.mastery).toBe('mastered');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('preserves an uncertain draft across disconnect and reconnect before reconciling', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Outcome unknown.', 'uncertain'),
    );
    model.selectConcept('a');
    model.updateDraft('preserved uncertain draft');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('uncertain');
    expect(model.uncertainReconciled).toBe(true);
    expect(model.busy).toBe(true);
    const refreshes = fake.refresh.mock.calls.length;

    model.disconnect();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(model.connectionStatus).toBe('disconnected');
    expect(model.stage).toBe('uncertain');
    expect(model.selected?.id).toBe('a');
    expect(model.draft).toBe('preserved uncertain draft');
    expect(model.outcome).toBe('correct');
    expect(model.tokenDraft).toBe('');

    runInAction(() => {
      fake.graph = [concept('a', masteredByDiagnostic())];
    });
    model.setEndpointDraft('ws://127.0.0.1:4711');
    model.setTokenDraft('token');
    model.connect();
    expect(model.stage).toBe('uncertain');
    expect(model.draft).toBe('preserved uncertain draft');

    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(fake.refresh).toHaveBeenCalledTimes(refreshes + 1);
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.saveError).toBeNull();
    expect(model.currentConcept?.mastery).toBe('mastered');
    expect(model.currentConcept?.masterySource).toBe('diagnostic');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('keeps the draft and offers return when an uncertain attempt loses its concept', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    const refresh = deferred();
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Outcome unknown.', 'uncertain'),
    );
    model.selectConcept('a');
    model.updateDraft('kept uncertain draft');
    model.setOutcome('partial');
    const submitted = model.submitAttempt();
    await flush();

    runInAction(() => {
      fake.graph = [concept('b')];
    });
    refresh.resolve();
    await submitted;
    expect(model.stage).toBe('uncertain');
    expect(model.eligibilityChanged).toBe(true);
    expect(model.uncertainReconciled).toBe(false);
    expect(model.draft).toBe('kept uncertain draft');
    expect(model.outcome).toBe('partial');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.backToConcepts()).toBe(true);
    expect(model.stage).toBe('list');
    expect(model.selected).toBeNull();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });
});

describe('PlacementModel shared connection lifecycle', () => {
  test('owns form drafts, clears the token on handoff and follows shared connection status', async () => {
    const { fake, model } = makeModel();
    model.start();
    expect(model.snapshot).toBe('disconnected');
    expect(model.connectionStatus).toBe('disconnected');

    model.setEndpointDraft('  ws://127.0.0.1:4711  ');
    model.setTokenDraft('secret-token');
    model.connect();
    expect(fake.connect).toHaveBeenCalledWith('ws://127.0.0.1:4711', 'secret-token');
    expect(model.tokenDraft).toBe('');
    expect(model.endpointDraft).toBe('  ws://127.0.0.1:4711  ');
    expect(model.connecting).toBe(true);
    expect(model.snapshot).toBe('loading');

    runInAction(() => {
      fake.graph = [concept('a')];
      fake.plan = [planItem('a', 1)];
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.selectConcept('a')).toBe(true);
    model.updateDraft('shared draft');
    model.setOutcome('partial');

    runInAction(() => {
      fake.status = 'reconnecting';
    });
    expect(model.snapshot).toBe('loading');
    expect(model.stage).toBe('diagnose');
    expect(model.selected?.id).toBe('a');
    expect(model.draft).toBe('shared draft');
    expect(model.outcome).toBe('partial');

    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.graphFresh).toBe(true);
    expect(model.selected?.id).toBe('a');
    expect(model.draft).toBe('shared draft');
    expect(model.outcome).toBe('partial');

    runInAction(() => {
      fake.status = 'disconnected';
    });
    expect(model.connectionStatus).toBe('disconnected');
    expect(model.stage).toBe('list');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.tokenDraft).toBe('');
    expect(fake.dispose).not.toHaveBeenCalled();
  });

  test('blocks connect and disconnect while a placement attempt is pending', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const record = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    model.selectConcept('a');
    model.setOutcome('correct');
    const submitted = model.submitAttempt();
    expect(model.writeInFlight).toBe(true);

    model.setEndpointDraft('ws://127.0.0.1:9999');
    model.setTokenDraft('other-token');
    model.disconnect();
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(model.connectionStatus).toBe('ready');
    expect(model.stage).toBe('pending');
    expect(model.tokenDraft).toBe('other-token');
    model.connect();
    expect(fake.connect).not.toHaveBeenCalled();
    expect(model.tokenDraft).toBe('other-token');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    record.resolve();
    await submitted;
    expect(model.stage).toBe('confirmed');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('clears the token on disconnect and exposes safe connection errors', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    model.setEndpointDraft('ws://127.0.0.1:4711');
    model.setTokenDraft('token');
    model.disconnect();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(model.tokenDraft).toBe('');
    expect(model.connectionStatus).toBe('disconnected');
    expect(model.stage).toBe('list');
    expect(model.selected).toBeNull();

    fake.connect.mockImplementationOnce(() => {
      throw new Error('Wait for the pending save to finish before reconnecting.');
    });
    model.setTokenDraft('token-2');
    model.connect();
    expect(model.connectError).toBe('Wait for the pending save to finish before reconnecting.');
    expect(model.tokenDraft).toBe('token-2');
    model.setEndpointDraft('ws://127.0.0.1:5000');
    expect(model.connectError).toBeNull();

    fake.connect.mockImplementationOnce(() => {
      runInAction(() => {
        fake.error = 'Authentication failed.';
        fake.status = 'error';
      });
    });
    model.connect();
    expect(model.tokenDraft).toBe('');
    expect(model.connectError).toBe('Authentication failed.');
    expect(model.snapshot).toBe('failed');
    expect(model.snapshotError).toBe('Authentication failed.');
    expect(model.connectionError).toBe('Authentication failed.');
  });

  test('disposes only its own reaction and ignores late callbacks without disposing the connection', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const record = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    model.selectConcept('a');
    model.updateDraft('pending answer');
    model.setOutcome('correct');
    model.setTokenDraft('secret-token');
    const submitted = model.submitAttempt();
    expect(model.pending).toBe(true);

    model.dispose();
    expect(fake.dispose).not.toHaveBeenCalled();
    expect(model.tokenDraft).toBe('');
    const refreshCalls = fake.refresh.mock.calls.length;
    runInAction(() => {
      fake.status = 'reconnecting';
    });
    runInAction(() => {
      fake.status = 'ready';
    });
    await flush();
    expect(fake.refresh.mock.calls).toHaveLength(refreshCalls);

    record.resolve();
    await submitted;
    expect(model.stage).toBe('pending');
    expect(model.draft).toBe('pending answer');
    expect(model.attemptAccepted).toBe(false);
    expect(fake.dispose).not.toHaveBeenCalled();

    model.start();
    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.draft).toBe('pending answer');
    expect(model.outcome).toBe('correct');
    expect(model.saveError).toBe(UNCERTAIN_PLACEMENT_MESSAGE);
    expect(fake.refresh.mock.calls).toHaveLength(refreshCalls + 1);
    runInAction(() => {
      fake.graph = [concept('a', masteredByDiagnostic())];
    });
    await model.refresh();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.currentConcept?.mastery).toBe('mastered');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.dispose).not.toHaveBeenCalled();

    model.start();
    expect(fake.refresh.mock.calls).toHaveLength(refreshCalls + 1);
  });
});
