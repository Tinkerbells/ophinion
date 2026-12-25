// New file (not derived from Paseo): tests for the app-local manual practice view model.

import {
  LEARNING_CONCEPT_TITLE_MAX_LENGTH,
  LEARNING_SELF_EXPLANATION_MAX_LENGTH,
} from '@ophinion/protocol/learning/descriptor';
import type {
  AttemptInput,
  AttemptOutcome,
  ConceptInput,
  LearningConceptView,
  LearningPlanItem,
} from '@ophinion/protocol/learning/descriptor';
import { makeObservable, observableRef, runInAction } from 'mobx';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  PENDING_CONNECT_ERROR,
  PENDING_DISCONNECT_ERROR,
  PracticeWriteError,
  type PracticeConnection,
} from './connection.js';
import {
  ATTEMPT_REFUSED_MESSAGE,
  BLANK_EXPLANATION_ERROR,
  BLANK_TITLE_ERROR,
  CONCEPT_SAVE_FAILED_MESSAGE,
  ELIGIBILITY_CHANGED_ERROR,
  EXPLANATION_TOO_LONG_ERROR,
  MISSING_OUTCOME_ERROR,
  PracticeModel,
  REFERENCE_TOO_LONG_ERROR,
  REFRESH_FAILED_MESSAGE,
  TITLE_TOO_LONG_ERROR,
  UNCERTAIN_ATTEMPT_MESSAGE,
  UNCERTAIN_CONCEPT_MESSAGE,
} from './model.js';

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  createConcept = vi.fn<(concept: ConceptInput) => Promise<void>>(() => Promise.resolve());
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

const models: PracticeModel[] = [];

function makeModel(): { readonly fake: FakeConnection; readonly model: PracticeModel } {
  const fake = new FakeConnection();
  const model = new PracticeModel(fake as unknown as PracticeConnection);
  models.push(model);
  return { fake, model };
}

async function readyModel(
  graph: readonly LearningConceptView[] = [],
  plan: readonly LearningPlanItem[] = [],
): Promise<{ readonly fake: FakeConnection; readonly model: PracticeModel }> {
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

function createdConcept(fake: FakeConnection): ConceptInput {
  const call = fake.createConcept.mock.calls[0];
  if (call === undefined) throw new Error('Expected createConcept to be called.');
  return call[0];
}

function createdConceptAt(fake: FakeConnection, index: number): ConceptInput {
  const call = fake.createConcept.mock.calls[index];
  if (call === undefined) throw new Error('Expected a createConcept call.');
  return call[0];
}

function recordedAttempt(fake: FakeConnection, index = 0): AttemptInput {
  const call = fake.recordAttempt.mock.calls[index];
  if (call === undefined) throw new Error('Expected recordAttempt to be called.');
  return call[0];
}

function deferredAt(list: readonly Deferred[], index: number): Deferred {
  const item = list[index];
  if (item === undefined) throw new Error('Expected a deferred refresh call.');
  return item;
}

afterEach(() => {
  for (const model of models) model.dispose();
  models.length = 0;
});

describe('PracticeModel snapshots and plan', () => {
  test('keeps the constructor pure and starts once when already ready', async () => {
    const fake = new FakeConnection();
    runInAction(() => {
      fake.graph = [concept('a')];
      fake.plan = [planItem('a', 1)];
      fake.status = 'ready';
    });
    const model = new PracticeModel(fake as unknown as PracticeConnection);
    models.push(model);

    expect(fake.refresh).not.toHaveBeenCalled();
    expect(model.snapshot).toBe('loading');

    model.start();
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.hasConcepts).toBe(true);

    model.start();
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    expect(model.snapshot).toBe('ready');
  });

  test('distinguishes disconnected, loading, failed and confirmed empty snapshots', async () => {
    const fake = new FakeConnection();
    const model = new PracticeModel(fake as unknown as PracticeConnection);
    models.push(model);
    model.start();

    expect(model.snapshot).toBe('disconnected');
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(false);
    expect(model.nothingDue).toBe(false);
    expect(model.plan).toEqual([]);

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
    expect(model.nothingDue).toBe(false);
    expect(model.plan).toEqual([]);
    expect(model.startRecall('a')).toBe(false);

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
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    pending.resolve();
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshing).toBe(false);
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(true);
    expect(model.nothingDue).toBe(false);
    expect(model.plan).toEqual([]);
    expect(model.nextItem).toBeNull();
  });

  test('orders by daemon position, joins the graph, and reports nothing due', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('b', 2, { reason: 'review' }), planItem('a', 1, { reason: 'new' })],
    );

    expect(model.plan.map((item) => item.conceptId)).toEqual(['a', 'b']);
    expect(model.plan.map((item) => item.position)).toEqual([1, 2]);
    expect(model.plan.map((item) => item.reason)).toEqual(['new', 'review']);
    expect(model.plan[0]?.concept?.id).toBe('a');
    expect(model.nextItem?.conceptId).toBe('a');
    expect(model.hasConcepts).toBe(true);
    expect(model.emptyGraph).toBe(false);
    expect(model.nothingDue).toBe(false);

    runInAction(() => {
      fake.plan = [];
    });
    expect(model.hasConcepts).toBe(true);
    expect(model.emptyGraph).toBe(false);
    expect(model.nothingDue).toBe(true);
    expect(model.nextItem).toBeNull();

    runInAction(() => {
      fake.plan = [planItem('b', 1, { reason: 'relearn' })];
    });
    expect(model.nothingDue).toBe(false);
    expect(model.nextItem?.conceptId).toBe('b');
    expect(model.nextItem?.reason).toBe('relearn');
  });

  test('preserves the loaded snapshot on a refresh failure and retries only reads', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    fake.refresh.mockRejectedValueOnce(new Error('Plan read failed.'));
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Plan read failed.');
    expect(model.snapshotError).toBe('Plan read failed.');
    expect(model.refreshing).toBe(false);
    expect(model.plan[0]?.conceptId).toBe('a');
    expect(model.nextItem).toBeNull();
    expect(model.hasConcepts).toBe(true);
    expect(model.emptyGraph).toBe(false);
    expect(model.nothingDue).toBe(false);
    expect(model.planFresh).toBe(false);
    expect(model.startRecall('a')).toBe(false);

    fake.refresh.mockRejectedValueOnce(new Error(''));
    await model.refresh();
    expect(model.refreshError).toBe(REFRESH_FAILED_MESSAGE);

    await model.refresh();
    expect(fake.refresh).toHaveBeenCalledTimes(4);
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBeNull();
    expect(model.planFresh).toBe(true);
    expect(model.nextItem?.conceptId).toBe('a');
  });

  test('reports a failed initial load without inventing a plan and retries reads', async () => {
    const fake = new FakeConnection();
    fake.refresh.mockRejectedValueOnce(new Error('First read failed.'));
    const model = new PracticeModel(fake as unknown as PracticeConnection);
    models.push(model);
    model.start();
    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.snapshot).toBe('failed');
    expect(model.refreshError).toBe('First read failed.');
    expect(model.snapshotError).toBe('First read failed.');
    expect(model.plan).toEqual([]);
    expect(model.nextItem).toBeNull();
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(false);
    expect(model.nothingDue).toBe(false);

    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBeNull();
    expect(model.emptyGraph).toBe(true);
  });

  test('coalesces explicit refreshes while a read is in flight and keeps the plan visible', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const pending = deferred();
    fake.refresh.mockImplementationOnce(() => pending.promise);

    const first = model.refresh();
    const second = model.refresh();
    expect(second).toBe(first);
    expect(fake.refresh).toHaveBeenCalledTimes(2);
    expect(model.snapshot).toBe('ready');
    expect(model.refreshing).toBe(true);
    expect(model.plan[0]?.conceptId).toBe('a');
    expect(model.nextItem).toBeNull();
    expect(model.planFresh).toBe(false);

    pending.resolve();
    await first;
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);
  });

  test('ignores stale refresh results after reconnect generations', async () => {
    const fake = new FakeConnection();
    const pending: Deferred[] = [];
    fake.refresh.mockImplementation(() => {
      const next = deferred();
      pending.push(next);
      return next.promise;
    });
    const model = new PracticeModel(fake as unknown as PracticeConnection);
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
    deferredAt(pending, 1).reject(new Error('Fresh read failed.'));
    await second;
    expect(model.snapshot).toBe('failed');
    expect(model.refreshError).toBe('Fresh read failed.');

    deferredAt(pending, 0).resolve();
    await first;
    expect(model.snapshot).toBe('failed');
    expect(model.refreshError).toBe('Fresh read failed.');

    const retry = model.refresh();
    expect(pending).toHaveLength(3);
    deferredAt(pending, 2).resolve();
    await retry;
    expect(model.snapshot).toBe('ready');

    const older = model.refresh();
    expect(pending).toHaveLength(4);
    runInAction(() => {
      fake.status = 'reconnecting';
    });
    runInAction(() => {
      fake.status = 'ready';
    });
    expect(pending).toHaveLength(5);
    const newer = model.refresh();
    deferredAt(pending, 4).resolve();
    await newer;
    expect(model.snapshot).toBe('ready');

    deferredAt(pending, 3).reject(new Error('Old read failed.'));
    await older;
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBeNull();
  });
});

describe('PracticeModel initial concept', () => {
  test('validates title and reference before saving', async () => {
    const { fake, model } = await readyModel();

    model.updateInitialTitle('   ');
    await model.saveInitialConcept();
    expect(model.initialTitleError).toBe(BLANK_TITLE_ERROR);
    expect(model.initialReferenceError).toBeNull();
    expect(model.creating).toBe(false);
    expect(fake.createConcept).not.toHaveBeenCalled();

    model.updateInitialTitle('x'.repeat(LEARNING_CONCEPT_TITLE_MAX_LENGTH + 1));
    expect(model.initialTitleError).toBeNull();
    await model.saveInitialConcept();
    expect(model.initialTitleError).toBe(TITLE_TOO_LONG_ERROR);
    expect(fake.createConcept).not.toHaveBeenCalled();

    model.updateInitialTitle('Recursion');
    model.updateInitialReference('r'.repeat(5000));
    await model.saveInitialConcept();
    expect(model.initialTitleError).toBeNull();
    expect(model.initialReferenceError).toBe(REFERENCE_TOO_LONG_ERROR);
    expect(fake.createConcept).not.toHaveBeenCalled();

    model.updateInitialReference('  calls itself  ');
    expect(model.initialReferenceError).toBeNull();
  });

  test('creates one concept with a stable ID and resets only after a fresh plan', async () => {
    const { fake, model } = await readyModel();
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    const create = deferred();
    const refresh = deferred();
    fake.createConcept.mockImplementationOnce(() => create.promise);
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    model.updateInitialTitle('  Recursion  ');
    model.updateInitialReference('  Calls itself.  ');

    const saved = model.saveInitialConcept();
    expect(model.creating).toBe(true);
    expect(model.initialAccepted).toBe(false);
    expect(model.saveInitialConcept()).toBe(saved);
    expect(fake.createConcept).toHaveBeenCalledTimes(1);

    const created = createdConcept(fake);
    expect(created).toEqual({
      id: expect.any(String),
      title: 'Recursion',
      description: 'Calls itself.',
      topic: 'general',
    });
    expect(created.id.length).toBeGreaterThan(0);
    expect(created.id.length).toBeLessThanOrEqual(128);

    model.resetInitialConcept();
    expect(model.initialTitle).toBe('  Recursion  ');
    expect(model.initialReference).toBe('  Calls itself.  ');

    runInAction(() => {
      fake.graph = [concept(created.id)];
      fake.plan = [planItem(created.id, 1)];
    });
    expect(model.initialBusy).toBe(true);
    expect(model.emptyGraph).toBe(true);
    expect(model.hasConcepts).toBe(false);
    expect(model.plan).toEqual([]);
    expect(model.nextItem).toBeNull();
    expect(model.startRecall(created.id)).toBe(false);

    create.resolve();
    await flush();
    expect(model.creating).toBe(false);
    expect(model.initialAccepted).toBe(true);
    expect(model.refreshing).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.initialTitle).toBe('  Recursion  ');
    expect(model.initialReference).toBe('  Calls itself.  ');
    expect(model.plan).toEqual([]);
    expect(fake.refresh).toHaveBeenCalledTimes(2);
    expect(model.refreshing).toBe(true);
    expect(model.initialBusy).toBe(true);
    expect(model.emptyGraph).toBe(true);
    expect(model.hasConcepts).toBe(false);
    expect(model.nothingDue).toBe(false);
    expect(model.planFresh).toBe(false);
    expect(model.nextItem).toBeNull();

    runInAction(() => {
      fake.graph = [concept(created.id)];
      fake.plan = [planItem(created.id, 1)];
    });
    expect(model.snapshot).toBe('ready');
    expect(model.emptyGraph).toBe(true);
    expect(model.hasConcepts).toBe(false);
    expect(model.plan).toEqual([]);
    expect(model.nextItem).toBeNull();
    expect(model.startRecall(created.id)).toBe(false);
    model.updateInitialTitle('Changed');
    expect(model.initialTitle).toBe('  Recursion  ');

    refresh.resolve();
    await saved;
    expect(model.initialAccepted).toBe(false);
    expect(model.initialBusy).toBe(false);
    expect(model.initialTitle).toBe('');
    expect(model.initialReference).toBe('');
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);
    expect(model.plan[0]?.conceptId).toBe(created.id);
    expect(model.nextItem?.conceptId).toBe(created.id);
    expect(model.startRecall(created.id)).toBe(true);
  });

  test('preserves values and the stable ID after a refused save and reuses it on retry', async () => {
    const { fake, model } = await readyModel();
    fake.createConcept.mockRejectedValueOnce(
      new Error('A concept with this title already exists.'),
    );
    model.updateInitialTitle('Recursion');
    model.updateInitialReference('Calls itself.');

    await model.saveInitialConcept();
    expect(model.creating).toBe(false);
    expect(model.initialAccepted).toBe(false);
    expect(model.initialError).toBe('A concept with this title already exists.');
    expect(model.initialTitle).toBe('Recursion');
    expect(model.initialReference).toBe('Calls itself.');
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(1);
    const refusedId = createdConcept(fake).id;

    model.updateInitialTitle('Recursion and base cases');
    expect(model.initialError).toBeNull();
    await model.saveInitialConcept();
    expect(fake.createConcept).toHaveBeenCalledTimes(2);
    const replayed = createdConceptAt(fake, 1);
    expect(replayed.id).toBe(refusedId);
    expect(replayed.title).toBe('Recursion and base cases');
    expect(model.initialTitle).toBe('');
    expect(model.initialError).toBeNull();
  });

  test('starts a fresh identity after resetting a refused draft', async () => {
    const { fake, model } = await readyModel();
    fake.createConcept.mockRejectedValueOnce(new Error('Refused once.'));
    model.updateInitialTitle('First');
    await model.saveInitialConcept();
    const firstId = createdConcept(fake).id;

    model.resetInitialConcept();
    expect(model.initialTitle).toBe('');
    expect(model.initialError).toBeNull();
    fake.createConcept.mockRejectedValueOnce(new Error('Refused again.'));
    model.updateInitialTitle('Second');
    await model.saveInitialConcept();
    const secondId = createdConceptAt(fake, 1).id;
    expect(secondId).not.toBe(firstId);
  });

  test('keeps a pending concept save stable across reconnect', async () => {
    const { fake, model } = await readyModel();
    const create = deferred();
    fake.createConcept.mockImplementationOnce(() => create.promise);
    model.updateInitialTitle('Recursion');
    model.updateInitialReference('Calls itself.');
    const saved = model.saveInitialConcept();

    runInAction(() => {
      fake.status = 'reconnecting';
    });
    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.creating).toBe(true);
    expect(model.initialAccepted).toBe(false);
    expect(model.initialTitle).toBe('Recursion');
    expect(model.initialReference).toBe('Calls itself.');
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);

    model.resetInitialConcept();
    expect(model.initialTitle).toBe('Recursion');

    create.resolve();
    await saved;
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(model.initialAccepted).toBe(false);
    expect(model.initialTitle).toBe('');
  });

  test('retries only reads when the refresh after concept acceptance fails', async () => {
    const { fake, model } = await readyModel();
    fake.refresh.mockRejectedValueOnce(new Error('Stale graph.'));
    model.updateInitialTitle('Recursion');
    model.updateInitialReference('Calls itself.');
    await model.saveInitialConcept();

    expect(model.initialAccepted).toBe(true);
    expect(model.initialBusy).toBe(true);
    expect(model.initialTitle).toBe('Recursion');
    expect(model.initialReference).toBe('Calls itself.');
    expect(model.initialError).toBeNull();
    expect(model.snapshot).toBe('ready');
    expect(model.emptyGraph).toBe(true);
    expect(model.plan).toEqual([]);
    expect(model.planFresh).toBe(false);
    expect(model.refreshError).toBe('Stale graph.');
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);
    const id = createdConcept(fake).id;

    fake.refresh.mockRejectedValueOnce(new Error('Still stale.'));
    await model.retryRefresh();
    expect(model.initialAccepted).toBe(true);
    expect(model.initialReference).toBe('Calls itself.');
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Still stale.');
    expect(model.startRecall(id)).toBe(false);
    expect(fake.createConcept).toHaveBeenCalledTimes(1);

    runInAction(() => {
      fake.graph = [concept(id)];
      fake.plan = [planItem(id, 1)];
    });
    await model.retryRefresh();
    expect(model.initialAccepted).toBe(false);
    expect(model.initialTitle).toBe('');
    expect(model.initialReference).toBe('');
    expect(model.snapshot).toBe('ready');
    expect(model.nextItem?.conceptId).toBe(id);
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
  });

  test('treats an uncertain initial concept save as requiring a fresh plan', async () => {
    const { fake, model } = await readyModel();
    const refresh = deferred();
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    fake.createConcept.mockRejectedValueOnce(new PracticeWriteError('   ', 'uncertain'));
    model.updateInitialTitle('Recursion');
    model.updateInitialReference('Calls itself.');
    const saved = model.saveInitialConcept();
    await flush();

    expect(model.creating).toBe(false);
    expect(model.initialAccepted).toBe(false);
    expect(model.initialWriteUncertain).toBe(true);
    expect(model.initialBusy).toBe(true);
    expect(model.initialError).toBe(UNCERTAIN_CONCEPT_MESSAGE);
    expect(model.initialTitle).toBe('Recursion');
    expect(model.initialReference).toBe('Calls itself.');
    expect(model.snapshot).toBe('ready');
    expect(model.emptyGraph).toBe(true);
    expect(model.planFresh).toBe(false);
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);
    const id = createdConcept(fake).id;

    await model.saveInitialConcept();
    model.updateInitialTitle('Changed');
    model.updateInitialReference('Changed');
    model.resetInitialConcept();
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(model.initialTitle).toBe('Recursion');
    expect(model.initialReference).toBe('Calls itself.');
    expect(model.startRecall(id)).toBe(false);

    refresh.reject(new Error('Recovery read failed.'));
    await saved;
    expect(model.initialWriteUncertain).toBe(true);
    expect(model.initialBusy).toBe(true);
    expect(model.refreshError).toBe('Recovery read failed.');
    expect(model.planFresh).toBe(false);
    expect(model.initialTitle).toBe('Recursion');

    await model.retryRefresh();
    expect(model.initialWriteUncertain).toBe(false);
    expect(model.initialBusy).toBe(false);
    expect(model.initialError).toBeNull();
    expect(model.initialTitle).toBe('Recursion');
    expect(model.initialReference).toBe('Calls itself.');
    expect(fake.createConcept).toHaveBeenCalledTimes(1);

    await model.saveInitialConcept();
    expect(fake.createConcept).toHaveBeenCalledTimes(2);
    expect(createdConceptAt(fake, 1).id).toBe(id);
    expect(model.initialTitle).toBe('');
  });

  test('reconciles an uncertain concept that landed in the refreshed plan', async () => {
    const { fake, model } = await readyModel();
    const refresh = deferred();
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    fake.createConcept.mockRejectedValueOnce(
      new PracticeWriteError('The concept save could not be confirmed.', 'uncertain'),
    );
    model.updateInitialTitle('Recursion');
    const saved = model.saveInitialConcept();
    await flush();
    const id = createdConcept(fake).id;

    runInAction(() => {
      fake.graph = [concept(id)];
      fake.plan = [planItem(id, 1)];
    });
    expect(model.emptyGraph).toBe(true);
    expect(model.startRecall(id)).toBe(false);

    refresh.resolve();
    await saved;
    runInAction(() => {
      fake.graph = [concept(id)];
      fake.plan = [planItem(id, 1)];
    });
    expect(model.initialWriteUncertain).toBe(false);
    expect(model.initialBusy).toBe(false);
    expect(model.initialTitle).toBe('');
    expect(model.snapshot).toBe('ready');
    expect(model.startRecall(id)).toBe(true);
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
  });

  test('blocks disconnect and reconnect while the initial concept save is pending', async () => {
    const { fake, model } = await readyModel();
    const create = deferred();
    fake.createConcept.mockImplementationOnce(() => create.promise);
    model.updateInitialTitle('Recursion');
    const saved = model.saveInitialConcept();
    expect(model.writeInFlight).toBe(true);

    model.setEndpointDraft('ws://127.0.0.1:9999');
    model.setTokenDraft('other-token');
    model.disconnect();
    expect(fake.disconnect).not.toHaveBeenCalled();
    expect(model.connectionStatus).toBe('ready');
    expect(model.connectError).toBe(PENDING_DISCONNECT_ERROR);
    expect(model.creating).toBe(true);
    expect(model.tokenDraft).toBe('other-token');
    model.connect();
    expect(fake.connect).not.toHaveBeenCalled();
    expect(model.connectError).toBe(PENDING_CONNECT_ERROR);
    expect(model.tokenDraft).toBe('other-token');
    expect(fake.createConcept).toHaveBeenCalledTimes(1);

    create.resolve();
    await saved;
    expect(fake.createConcept).toHaveBeenCalledTimes(1);
    expect(model.initialTitle).toBe('');
  });
});

describe('PracticeModel recall and confirmation', () => {
  test('pins the selected concept and refuses to replace an unsaved draft', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    expect(model.startRecall('missing')).toBe(false);
    expect(model.startRecall('a')).toBe(true);
    expect(model.selected?.conceptId).toBe('a');
    expect(model.stage).toBe('recall');

    model.updateDraft('first draft');
    model.setOutcome('partial');
    model.revealReference();
    expect(model.stage).toBe('review');

    runInAction(() => {
      fake.plan = [planItem('b', 1), planItem('a', 2)];
    });
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('first draft');
    expect(model.outcome).toBe('partial');
    expect(model.eligibilityChanged).toBe(false);
    expect(model.nextItem?.conceptId).toBe('b');

    expect(model.startRecall('b')).toBe(false);
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('first draft');

    model.backToPlan();
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.referenceRevealed).toBe(false);

    expect(model.startRecall('b')).toBe(true);
    expect(model.selected?.conceptId).toBe('b');
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.referenceRevealed).toBe(false);
  });

  test('reveals the reference without recording an attempt and identifies a missing reference', async () => {
    const { fake, model } = await readyModel(
      [
        concept('a', { description: '  Compare and contrast.  ' }),
        concept('b', { description: '  ' }),
      ],
      [planItem('a', 1), planItem('b', 2)],
    );

    expect(model.startRecall('a')).toBe(true);
    expect(model.reference).toBe('Compare and contrast.');
    expect(model.referenceMissing).toBe(false);
    expect(model.referenceRevealed).toBe(false);
    model.updateDraft('answer');
    model.revealReference();
    expect(model.referenceRevealed).toBe(true);
    expect(model.stage).toBe('review');
    expect(model.draft).toBe('answer');
    model.revealReference();
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.backToPlan();
    expect(model.startRecall('b')).toBe(true);
    expect(model.reference).toBeNull();
    expect(model.referenceMissing).toBe(true);
    model.revealReference();
    expect(model.referenceRevealed).toBe(true);
    expect(model.referenceMissing).toBe(true);
    model.updateDraft('still editable');
    expect(model.draft).toBe('still editable');
    expect(fake.recordAttempt).not.toHaveBeenCalled();
  });

  test('requires a nonblank explanation and an explicit outcome before submitting', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    expect(model.startRecall('a')).toBe(true);
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.draftError).toBe(BLANK_EXPLANATION_ERROR);
    expect(model.outcomeError).toBeNull();
    expect(model.saveError).toBeNull();
    expect(model.stage).toBe('recall');
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.updateDraft('   \n ');
    expect(model.draftError).toBeNull();
    await model.submitAttempt();
    expect(model.draftError).toBe(BLANK_EXPLANATION_ERROR);
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.updateDraft('x'.repeat(LEARNING_SELF_EXPLANATION_MAX_LENGTH + 1));
    await model.submitAttempt();
    expect(model.draftError).toBe(EXPLANATION_TOO_LONG_ERROR);
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.backToPlan();
    expect(model.startRecall('a')).toBe(true);
    model.updateDraft('my answer');
    await model.submitAttempt();
    expect(model.draftError).toBeNull();
    expect(model.outcomeError).toBe(MISSING_OUTCOME_ERROR);
    expect(model.stage).toBe('recall');
    expect(model.draft).toBe('my answer');
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.setOutcome('partial');
    expect(model.outcomeError).toBeNull();
  });

  test.each<AttemptOutcome>(['correct', 'partial', 'incorrect'])(
    'submits %s once with recall mode, session ID and no client timestamp',
    async (outcome) => {
      const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
      expect(model.startRecall('a')).toBe(true);
      model.updateDraft('Because pointers.');
      model.setOutcome(outcome);

      await model.submitAttempt();
      expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
      const attempt = recordedAttempt(fake);
      expect(attempt).toEqual({
        conceptId: 'a',
        mode: 'recall',
        outcome,
        sessionId: expect.any(String),
        selfExplanation: 'Because pointers.',
      });
      expect(attempt).not.toHaveProperty('answeredAt');
      expect(attempt.sessionId?.length).toBeGreaterThan(0);
      expect(model.stage).toBe('confirmed');
      expect(model.attemptAccepted).toBe(true);
      expect(model.snapshot).toBe('ready');
      expect(model.pending).toBe(false);
      expect(model.nextItem?.conceptId).toBe('a');
    },
  );

  test('disables duplicate actions while a submission is pending', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    const record = deferred();
    const refresh = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');

    const first = model.submitAttempt();
    expect(model.stage).toBe('pending');
    expect(model.pending).toBe(true);
    expect(model.attemptAccepted).toBe(false);
    const duplicate = model.submitAttempt();
    expect(duplicate).toBe(first);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    model.updateDraft('changed');
    model.setOutcome('incorrect');
    model.revealReference();
    model.backToPlan();
    model.finishSession();
    expect(model.continueToNext()).toBe(false);
    expect(model.startRecall('b')).toBe(false);
    expect(model.draft).toBe('answer');
    expect(model.outcome).toBe('correct');
    expect(model.referenceRevealed).toBe(false);
    expect(model.selected?.conceptId).toBe('a');
    expect(model.stage).toBe('pending');

    record.resolve();
    await flush();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.refreshing).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.plan[0]?.conceptId).toBe('a');
    expect(model.nextItem).toBeNull();
    expect(model.planFresh).toBe(false);

    refresh.resolve();
    await first;
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);
    expect(model.nextItem?.conceptId).toBe('a');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('preserves draft and assessment when a write is refused and allows explicit resubmit', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Answer refused by daemon.', 'refused'),
    );
    model.startRecall('a');
    model.updateDraft('original answer');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('refused');
    expect(model.saveError).toBe('Answer refused by daemon.');
    expect(model.draft).toBe('original answer');
    expect(model.outcome).toBe('correct');
    expect(model.attemptAccepted).toBe(false);
    expect(model.pending).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(1);

    model.updateDraft('revised answer');
    expect(model.stage).toBe('recall');
    expect(model.saveError).toBeNull();
    expect(model.draft).toBe('revised answer');
    expect(model.outcome).toBe('correct');

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(2);
    expect(recordedAttempt(fake, 0).selfExplanation).toBe('original answer');
    expect(recordedAttempt(fake, 1).selfExplanation).toBe('revised answer');
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
  });

  test('keeps the draft and refuses to write when eligibility changes during recall', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    model.startRecall('a');
    model.updateDraft('kept draft');
    model.revealReference();
    model.setOutcome('partial');

    runInAction(() => {
      fake.plan = [planItem('b', 1)];
    });
    expect(model.eligibilityChanged).toBe(true);
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('kept draft');
    expect(model.outcome).toBe('partial');
    expect(model.stage).toBe('review');
    expect(model.startRecall('b')).toBe(false);
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('kept draft');

    await model.submitAttempt();
    expect(model.saveError).toBe(ELIGIBILITY_CHANGED_ERROR);
    expect(model.stage).toBe('review');
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('kept draft');
    expect(model.outcome).toBe('partial');
    expect(model.pending).toBe(false);
    expect(fake.recordAttempt).not.toHaveBeenCalled();
    expect(model.nextItem?.conceptId).toBe('b');

    model.updateDraft('edited draft');
    expect(model.eligibilityChanged).toBe(true);
    await model.submitAttempt();
    expect(model.saveError).toBe(ELIGIBILITY_CHANGED_ERROR);
    expect(fake.recordAttempt).not.toHaveBeenCalled();

    model.backToPlan();
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.eligibilityChanged).toBe(false);
    expect(model.saveError).toBeNull();
    expect(model.startRecall('a')).toBe(false);
    expect(model.startRecall('b')).toBe(true);
  });

  test('waits for fresh reads after acceptance before offering the next item', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    const record = deferred();
    const refresh = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');

    const submitted = model.submitAttempt();
    record.resolve();
    await flush();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.refreshing).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.nextItem).toBeNull();
    expect(model.plan[0]?.conceptId).toBe('a');
    expect(model.hasConcepts).toBe(true);
    expect(model.planFresh).toBe(false);
    expect(fake.refresh).toHaveBeenCalledTimes(2);

    runInAction(() => {
      fake.plan = [planItem('b', 1, { reason: 'review' })];
    });
    refresh.resolve();
    await submitted;
    expect(model.snapshot).toBe('ready');
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.nextItem?.conceptId).toBe('b');
    expect(model.nextItem?.reason).toBe('review');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    expect(model.continueToNext()).toBe(true);
    expect(model.stage).toBe('recall');
    expect(model.selected?.conceptId).toBe('b');
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.attemptAccepted).toBe(false);
  });

  test('confirms acceptance and retries only reads when the refresh fails', async () => {
    const { fake, model } = await readyModel(
      [concept('a'), concept('b')],
      [planItem('a', 1), planItem('b', 2)],
    );
    fake.refresh.mockRejectedValueOnce(new Error('Projection read failed.'));
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Projection read failed.');
    expect(model.snapshotError).toBe('Projection read failed.');
    expect(model.nextItem).toBeNull();
    expect(model.plan.map((item) => item.conceptId)).toEqual(['a', 'b']);
    expect(model.planFresh).toBe(false);
    expect(model.continueToNext()).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    fake.refresh.mockRejectedValueOnce(new Error('Still failing.'));
    await model.retryRefresh();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Still failing.');
    expect(model.nextItem).toBeNull();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    runInAction(() => {
      fake.plan = [planItem('b', 1, { reason: 'review' })];
    });
    await model.retryRefresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBeNull();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.nextItem?.conceptId).toBe('b');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    model.finishSession();
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.attemptAccepted).toBe(false);
  });

  test('keeps one pending submission across reconnect and refreshes after acceptance', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const record = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');
    const submitted = model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    runInAction(() => {
      fake.status = 'reconnecting';
    });
    expect(model.snapshot).toBe('loading');
    expect(model.stage).toBe('pending');
    expect(model.pending).toBe(true);
    expect(model.draft).toBe('answer');
    expect(model.outcome).toBe('correct');
    model.finishSession();
    expect(model.stage).toBe('pending');
    expect(model.submitAttempt()).toBe(submitted);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.stage).toBe('pending');
    expect(model.nextItem).toBeNull();
    expect(model.attemptAccepted).toBe(false);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    record.resolve();
    await submitted;
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.nextItem?.conceptId).toBe('a');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('allows continuing on the same due item and makes finishing start a new session', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    model.startRecall('a');
    model.updateDraft('first answer');
    model.setOutcome('correct');
    await model.submitAttempt();
    expect(model.stage).toBe('confirmed');
    expect(model.nextItem?.conceptId).toBe('a');

    expect(model.continueToNext()).toBe(true);
    model.updateDraft('second answer');
    model.setOutcome('incorrect');
    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(2);
    expect(recordedAttempt(fake, 0).sessionId).toBe(recordedAttempt(fake, 1).sessionId);

    model.finishSession();
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.nextItem?.conceptId).toBe('a');

    model.startRecall('a');
    model.updateDraft('third answer');
    model.setOutcome('partial');
    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(3);
    expect(recordedAttempt(fake, 2).sessionId).not.toBe(recordedAttempt(fake, 0).sessionId);
  });

  test('blocks disconnect and reconnect while a recall submission is pending', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const record = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    model.startRecall('a');
    model.updateDraft('answer');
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

  test('treats an unknown outcome as uncertain and prevents resubmitting that attempt', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const refresh = deferred();
    fake.refresh.mockImplementationOnce(() => refresh.promise);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError(
        'The daemon could not confirm the save. Refresh and check progress before trying again.',
        'uncertain',
      ),
    );
    model.startRecall('a');
    model.updateDraft('unsure answer');
    model.setOutcome('partial');
    const submitted = model.submitAttempt();
    await flush();

    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.pending).toBe(false);
    expect(model.writeInFlight).toBe(false);
    expect(model.attemptAccepted).toBe(false);
    expect(model.saveError).toBe(
      'The daemon could not confirm the save. Refresh and check progress before trying again.',
    );
    expect(model.draft).toBe('unsure answer');
    expect(model.outcome).toBe('partial');
    expect(model.selected?.conceptId).toBe('a');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);
    expect(model.refreshing).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(false);
    expect(model.nextItem).toBeNull();

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    model.updateDraft('changed');
    model.setOutcome('correct');
    model.revealReference();
    expect(model.draft).toBe('unsure answer');
    expect(model.outcome).toBe('partial');
    expect(model.referenceRevealed).toBe(false);
    expect(model.startRecall('a')).toBe(false);
    expect(model.continueToNext()).toBe(false);
    model.backToPlan();
    model.finishSession();
    expect(model.stage).toBe('uncertain');
    expect(model.selected?.conceptId).toBe('a');

    refresh.resolve();
    await submitted;
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);
    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.nextItem).toBeNull();
    expect(model.startRecall('a')).toBe(false);
    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    model.backToPlan();
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.saveError).toBeNull();
    expect(model.attemptUncertain).toBe(false);
    expect(model.startRecall('a')).toBe(true);
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('keeps an uncertain attempt blocked when the recovery refresh fails and retries reads only', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    fake.recordAttempt.mockRejectedValueOnce(
      new PracticeWriteError('Outcome unknown.', 'uncertain'),
    );
    fake.refresh.mockRejectedValueOnce(new Error('Recovery read failed.'));
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');

    await model.submitAttempt();
    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.saveError).toBe('Outcome unknown.');
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBe('Recovery read failed.');
    expect(model.planFresh).toBe(false);
    expect(model.nextItem).toBeNull();
    expect(model.draft).toBe('answer');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(fake.refresh).toHaveBeenCalledTimes(2);

    model.backToPlan();
    model.finishSession();
    await model.submitAttempt();
    expect(model.stage).toBe('uncertain');
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('answer');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    fake.refresh.mockRejectedValueOnce(new Error('Still failing.'));
    await model.retryRefresh();
    expect(model.refreshError).toBe('Still failing.');
    expect(model.stage).toBe('uncertain');
    model.backToPlan();
    expect(model.stage).toBe('uncertain');

    await model.retryRefresh();
    expect(model.snapshot).toBe('ready');
    expect(model.refreshError).toBeNull();
    expect(model.planFresh).toBe(true);
    expect(model.stage).toBe('uncertain');
    expect(model.attemptUncertain).toBe(true);
    expect(model.nextItem).toBeNull();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);

    model.backToPlan();
    expect(model.stage).toBe('plan');
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
  });

  test('resets confirmed progress on explicit disconnect', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');
    await model.submitAttempt();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.selected?.conceptId).toBe('a');

    model.setEndpointDraft('ws://127.0.0.1:4711');
    model.setTokenDraft('token');
    model.disconnect();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(model.connectionStatus).toBe('disconnected');
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.attemptAccepted).toBe(false);
    expect(model.attemptUncertain).toBe(false);
    expect(model.nextItem).toBeNull();
    expect(model.plan).toEqual([]);
    expect(model.snapshot).toBe('disconnected');
    expect(model.tokenDraft).toBe('');
    expect(model.endpointDraft).toBe('ws://127.0.0.1:4711');
  });

  test('resets recall and initial drafts when connecting to a new session', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    model.startRecall('a');
    model.updateDraft('draft');
    model.revealReference();
    model.setOutcome('partial');
    model.updateInitialTitle('Stale title');
    model.updateInitialReference('Stale reference');
    model.setEndpointDraft('ws://127.0.0.1:5000');
    model.setTokenDraft('new-token');

    model.connect();
    expect(fake.connect).toHaveBeenCalledTimes(1);
    expect(fake.connect).toHaveBeenLastCalledWith('ws://127.0.0.1:5000', 'new-token');
    expect(model.tokenDraft).toBe('');
    expect(model.connectionStatus).toBe('connecting');
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.outcome).toBeNull();
    expect(model.referenceRevealed).toBe(false);
    expect(model.attemptAccepted).toBe(false);
    expect(model.initialTitle).toBe('');
    expect(model.initialReference).toBe('');
  });

  test('preserves recall and confirmed state across a transient reconnect', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    model.startRecall('a');
    model.updateDraft('keep me');
    model.setOutcome('partial');

    runInAction(() => {
      fake.status = 'reconnecting';
    });
    expect(model.stage).toBe('recall');
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('keep me');
    expect(model.outcome).toBe('partial');
    expect(model.connectionStatus).toBe('reconnecting');

    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.stage).toBe('recall');
    expect(model.selected?.conceptId).toBe('a');
    expect(model.draft).toBe('keep me');
    expect(model.outcome).toBe('partial');
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);

    await model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);

    runInAction(() => {
      fake.status = 'reconnecting';
    });
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    runInAction(() => {
      fake.status = 'ready';
    });
    await model.refresh();
    expect(model.stage).toBe('confirmed');
    expect(model.attemptAccepted).toBe(true);
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);
    expect(model.nextItem?.conceptId).toBe('a');
  });

  test('disposes only its own reaction, ignores late callbacks and restarts cleanly', async () => {
    const { fake, model } = await readyModel([concept('a')], [planItem('a', 1)]);
    const record = deferred();
    fake.recordAttempt.mockImplementationOnce(() => record.promise);
    model.startRecall('a');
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
    expect(model.saveError).toBe(UNCERTAIN_ATTEMPT_MESSAGE);
    expect(fake.refresh.mock.calls).toHaveLength(refreshCalls + 1);
    await model.refresh();
    expect(model.snapshot).toBe('ready');
    expect(model.planFresh).toBe(true);
    model.submitAttempt();
    expect(fake.recordAttempt).toHaveBeenCalledTimes(1);
    model.backToPlan();
    expect(model.stage).toBe('plan');
    expect(model.selected).toBeNull();
    expect(model.draft).toBe('');
    expect(model.attemptUncertain).toBe(false);

    model.start();
    expect(fake.refresh.mock.calls).toHaveLength(refreshCalls + 1);
  });

  test('owns connection drafts, clears the token on handoff and exposes safe errors', () => {
    const { fake, model } = makeModel();
    model.start();
    expect(model.snapshot).toBe('disconnected');

    model.setEndpointDraft('  ws://127.0.0.1:4711  ');
    model.setTokenDraft('secret-token');
    model.connect();
    expect(fake.connect).toHaveBeenCalledWith('ws://127.0.0.1:4711', 'secret-token');
    expect(model.tokenDraft).toBe('');
    expect(model.endpointDraft).toBe('  ws://127.0.0.1:4711  ');
    expect(model.connecting).toBe(true);
    expect(model.connectionStatus).toBe('connecting');

    model.connect();
    expect(fake.connect).toHaveBeenCalledTimes(1);

    model.setTokenDraft('again');
    model.disconnect();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);
    expect(model.tokenDraft).toBe('');
    expect(model.endpointDraft).toBe('  ws://127.0.0.1:4711  ');
    expect(model.connecting).toBe(false);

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
    expect(fake.connect).toHaveBeenCalledTimes(3);

    runInAction(() => {
      fake.graph = [concept('a')];
      fake.plan = [planItem('a', 1)];
      fake.error = 'Authentication failed.';
      fake.status = 'error';
    });
    expect(model.snapshot).toBe('failed');
    expect(model.snapshotError).toBe('Authentication failed.');
    expect(model.connectionError).toBe('Authentication failed.');
    expect(model.connectError).toBe('Authentication failed.');
    expect(model.hasConcepts).toBe(false);
    expect(model.emptyGraph).toBe(false);
    expect(model.nothingDue).toBe(false);
    expect(model.plan).toEqual([]);
    expect(model.startRecall('a')).toBe(false);
  });

  test('uses safe fallback messages for empty or unstructured failures', async () => {
    const { fake, model } = await readyModel();
    fake.createConcept.mockRejectedValueOnce(new Error('   '));
    model.updateInitialTitle('Recursion');
    await model.saveInitialConcept();
    expect(model.initialError).toBe(CONCEPT_SAVE_FAILED_MESSAGE);
    expect(model.initialAccepted).toBe(false);

    fake.recordAttempt.mockRejectedValueOnce('unstructured');
    // The initial form still owns the rejected create; reset so recall uses the confirmed plan.
    model.resetInitialConcept();
    runInAction(() => {
      fake.graph = [concept('a')];
      fake.plan = [planItem('a', 1)];
    });
    await model.refresh();
    model.startRecall('a');
    model.updateDraft('answer');
    model.setOutcome('correct');
    await model.submitAttempt();
    expect(model.stage).toBe('refused');
    expect(model.saveError).toBe(ATTEMPT_REFUSED_MESSAGE);
    expect(model.draft).toBe('answer');
  });
});
