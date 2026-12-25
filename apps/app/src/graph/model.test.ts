// New file (not derived from Paseo): tests for the app-local manual graph view model.

import type {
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
} from '../practice/connection.js';
import {
  BLANK_CONCEPT_TITLE_ERROR,
  CONCEPT_HAS_DEPENDENTS_MESSAGE,
  CONCEPT_SAVE_RECONCILE_MESSAGE,
  CONCEPT_UNAVAILABLE_MESSAGE,
  GraphModel,
  PREREQUISITE_CYCLE_MESSAGE,
  PREREQUISITE_MISSING_MESSAGE,
  PREREQUISITE_SAVE_RECONCILE_MESSAGE,
  REMOVE_STILL_PRESENT_MESSAGE,
} from './model.js';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

// Promise.withResolvers exists at runtime on supported Node versions; ES2023 lib types omit it.
const promiseApi = Promise as unknown as {
  withResolvers(): Deferred;
};

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function makeConcept(
  id: string,
  title: string,
  extra: Partial<LearningConceptView> = {},
): LearningConceptView {
  return {
    id,
    title,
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
    ...extra,
  };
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
  updateConcept = vi.fn<(concept: ConceptInput) => Promise<void>>(() => Promise.resolve());
  setPrerequisites = vi.fn<(conceptId: string, prerequisites: string[]) => Promise<void>>(() =>
    Promise.resolve(),
  );
  removeConcept = vi.fn<(conceptId: string) => Promise<void>>(() => Promise.resolve());

  constructor() {
    makeObservable(this, {
      status: observableRef,
      error: observableRef,
      graph: observableRef,
      plan: observableRef,
    });
  }
}

function setGraph(connection: FakeConnection, graph: readonly LearningConceptView[]): void {
  runInAction(() => {
    connection.graph = graph;
  });
}

const models: GraphModel[] = [];

afterEach(() => {
  for (const model of models.splice(0)) model.dispose();
});

async function readyModel(
  graph: readonly LearningConceptView[] = [],
): Promise<{ readonly model: GraphModel; readonly connection: FakeConnection }> {
  const connection = new FakeConnection();
  runInAction(() => {
    connection.graph = graph;
    connection.status = 'ready';
  });
  const model = new GraphModel(connection as unknown as PracticeConnection);
  models.push(model);
  model.start();
  await flush();
  return { model, connection };
}

describe('GraphModel', () => {
  test('distinguishes loading, failed and empty graph states', async () => {
    const connection = new FakeConnection();
    let resolveRefresh!: () => void;
    connection.refresh.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const model = new GraphModel(connection as unknown as PracticeConnection);
    models.push(model);
    model.start();
    expect(model.snapshot).toBe('disconnected');
    expect(model.emptyGraph).toBe(false);

    model.setEndpointDraft(' ws://127.0.0.1:4317 ');
    model.setTokenDraft('secret-token');
    model.connect();
    expect(connection.connect).toHaveBeenCalledWith('ws://127.0.0.1:4317', 'secret-token');
    expect(model.tokenDraft).toBe('');
    expect(model.connectionStatus).toBe('connecting');
    expect(model.snapshot).toBe('loading');

    runInAction(() => {
      connection.error = 'Authentication failed. Check the access token.';
      connection.status = 'error';
    });
    await flush();
    expect(model.snapshot).toBe('failed');
    expect(model.snapshotError).toBe('Authentication failed. Check the access token.');
    expect(model.connectError).toBe('Authentication failed. Check the access token.');

    runInAction(() => {
      connection.error = null;
      connection.graph = [];
      connection.status = 'ready';
    });
    await flush();
    expect(model.snapshot).toBe('loading');
    expect(model.refreshing).toBe(true);
    expect(connection.refresh).toHaveBeenCalledTimes(1);
    resolveRefresh();
    await flush();
    expect(model.snapshot).toBe('ready');
    expect(model.emptyGraph).toBe(true);
    expect(model.hasConcepts).toBe(false);
    expect(model.groups).toEqual([]);

    connection.refresh.mockRejectedValueOnce(new Error('Could not refresh the graph. Try again.'));
    runInAction(() => {
      connection.status = 'connecting';
    });
    runInAction(() => {
      connection.status = 'ready';
    });
    await flush();
    expect(model.snapshot).toBe('failed');
    expect(model.snapshotError).toBe('Could not refresh the graph. Try again.');
  });

  test('groups confirmed concepts by topic and filters with search', async () => {
    const graph = [
      makeConcept('b', 'Beta', { topic: 'math', description: 'Algebra reference' }),
      makeConcept('a', 'Alpha', { topic: 'math' }),
      makeConcept('c', 'Gamma', { topic: 'history', description: 'Roman empire' }),
      makeConcept('d', 'Delta', { topic: 'general' }),
    ];
    const { model } = await readyModel(graph);

    expect(model.groups.map((group) => group.topic)).toEqual(['general', 'history', 'math']);
    expect(model.groups.find((group) => group.topic === 'math')?.concepts.map((c) => c.id)).toEqual(
      ['a', 'b'],
    );

    model.setSearch('algebra');
    expect(model.filteredConcepts.map((concept) => concept.id)).toEqual(['b']);
    expect(model.groups.map((group) => group.topic)).toEqual(['math']);

    model.setSearch('HISTORY');
    expect(model.filteredConcepts.map((concept) => concept.id)).toEqual(['c']);

    model.setSearch('nothing matches');
    expect(model.filteredConcepts).toEqual([]);
    expect(model.searchResultsEmpty).toBe(true);

    model.setSearch('   ');
    expect(model.filteredConcepts).toHaveLength(4);
    expect(model.searchResultsEmpty).toBe(false);
  });

  test('retains a stable concept id and draft across refused and uncertain create writes', async () => {
    const { model, connection } = await readyModel([]);
    connection.updateConcept.mockClear();
    connection.refresh.mockClear();

    model.openCreate();
    expect(model.creating).toBe(true);
    model.updateDraftTitle('   ');
    await model.saveConcept();
    expect(connection.updateConcept).not.toHaveBeenCalled();
    expect(model.draftTitleError).toBe(BLANK_CONCEPT_TITLE_ERROR);

    model.updateDraftTitle('New concept');
    model.updateDraftDescription('Reference');
    model.updateDraftTopic('');
    connection.updateConcept.mockRejectedValueOnce(
      new PracticeWriteError('The daemon refused the request.', 'refused'),
    );
    const first = model.saveConcept();
    const duplicate = model.saveConcept();
    expect(duplicate).toBe(first);
    expect(model.savingConcept).toBe(true);
    expect(model.writeInFlight).toBe(true);
    await first;
    expect(connection.updateConcept).toHaveBeenCalledTimes(1);
    const refusedConcept = connection.updateConcept.mock.calls[0]?.[0];
    expect(refusedConcept).toMatchObject({
      title: 'New concept',
      description: 'Reference',
      topic: 'general',
    });
    const stableId = refusedConcept?.id;
    expect(stableId).toBeTruthy();
    expect(model.pendingCreateId).toBe(stableId);
    expect(model.draftTitle).toBe('New concept');
    expect(model.savingConcept).toBe(false);
    expect(model.writeErrorKind).toBe('refused');
    expect(model.creating).toBe(true);
    expect(model.groups).toEqual([]);

    connection.updateConcept.mockRejectedValueOnce(
      new PracticeWriteError(
        'The connection closed before the daemon confirmed the save.',
        'uncertain',
      ),
    );
    await model.saveConcept();
    expect(connection.updateConcept).toHaveBeenCalledTimes(2);
    expect(connection.updateConcept.mock.calls[1]?.[0].id).toBe(stableId);
    expect(connection.refresh).toHaveBeenCalledTimes(1);
    expect(model.pendingCreateId).toBe(stableId);
    expect(model.draftTitle).toBe('New concept');
    expect(model.writeErrorKind).toBe('uncertain');
    expect(model.writeError).toBe(CONCEPT_SAVE_RECONCILE_MESSAGE);
    expect(model.upsertUncertain).toBe(false);
    expect(model.savingConcept).toBe(false);
    await flush();
    expect(connection.updateConcept).toHaveBeenCalledTimes(2);

    connection.updateConcept.mockImplementationOnce(async (concept) => {
      setGraph(connection, [
        makeConcept(concept.id, concept.title, {
          ...(concept.description !== undefined ? { description: concept.description } : {}),
          topic: concept.topic ?? 'general',
        }),
      ]);
    });
    await model.saveConcept();
    expect(connection.updateConcept).toHaveBeenCalledTimes(3);
    expect(connection.updateConcept.mock.calls[2]?.[0].id).toBe(stableId);
    expect(model.creating).toBe(false);
    expect(model.pendingCreateId).toBeNull();
    expect(model.draftTitle).toBe('');
    expect(model.emptyGraph).toBe(false);
    expect(model.concepts.map((concept) => concept.id)).toEqual([stableId]);
  });

  test('edits a concept while preserving its identity, prerequisites and attempt history', async () => {
    const original = makeConcept('a', 'Alpha', {
      topic: 'math',
      description: 'Old reference',
      prerequisites: ['b'],
      mastery: 'reviewing',
      masterySource: 'reviews',
      stage: 2,
      attemptCount: 4,
      lastOutcome: 'correct',
    });
    const prerequisite = makeConcept('b', 'Beta', { topic: 'math' });
    const { model, connection } = await readyModel([original, prerequisite]);
    connection.updateConcept.mockClear();

    expect(model.openEdit('a')).toBe(true);
    expect(model.draftTitle).toBe('Alpha');
    expect(model.draftDescription).toBe('Old reference');
    expect(model.draftTopic).toBe('math');
    expect(model.prerequisiteDraft).toEqual(['b']);
    expect(model.isPrerequisiteSelected('b')).toBe(true);

    model.updateDraftTitle('Alpha revised');
    model.updateDraftDescription('');
    model.updateDraftTopic('algebra');
    connection.updateConcept.mockImplementationOnce(async (input) => {
      const updated = makeConcept('a', input.title, {
        topic: input.topic ?? 'general',
        ...(input.description !== undefined ? { description: input.description } : {}),
        prerequisites: ['b'],
        mastery: 'reviewing',
        masterySource: 'reviews',
        stage: 2,
        attemptCount: 4,
        lastOutcome: 'correct',
      });
      setGraph(connection, [updated, prerequisite]);
    });
    await model.saveConcept();

    expect(connection.updateConcept).toHaveBeenCalledTimes(1);
    expect(connection.updateConcept.mock.calls[0]?.[0]).toEqual({
      id: 'a',
      title: 'Alpha revised',
      topic: 'algebra',
    });
    expect(model.editingId).toBe('a');
    expect(model.editingConcept).toMatchObject({
      id: 'a',
      title: 'Alpha revised',
      topic: 'algebra',
      prerequisites: ['b'],
      attemptCount: 4,
      lastOutcome: 'correct',
    });
    expect(model.prerequisiteDraft).toEqual(['b']);
    expect(model.draftTitle).toBe('Alpha revised');
    expect(model.upsertAccepted).toBe(false);
  });

  test('excludes self from prerequisites and keeps the draft on cycle or missing rejection', async () => {
    const graph = [
      makeConcept('a', 'Alpha', { topic: 'math' }),
      makeConcept('b', 'Beta', { topic: 'math', prerequisites: ['a'] }),
      makeConcept('c', 'Gamma', { topic: 'history' }),
    ];
    const { model, connection } = await readyModel(graph);
    connection.setPrerequisites.mockClear();
    connection.refresh.mockClear();

    model.openEdit('b');
    expect(model.prerequisiteOptions.map((concept) => concept.id)).toEqual(['c', 'a']);
    expect(model.prerequisiteOptions.some((concept) => concept.id === 'b')).toBe(false);
    model.togglePrerequisite('b');
    expect(model.prerequisiteDraft).toEqual(['a']);

    model.setPrerequisiteSearch('gamma');
    expect(model.prerequisiteOptions.map((concept) => concept.id)).toEqual(['c']);
    expect(model.isPrerequisiteSelected('a')).toBe(true);
    model.togglePrerequisite('c');
    expect(model.prerequisiteDraft).toEqual(['a', 'c']);
    model.togglePrerequisite('a');
    expect(model.prerequisiteDraft).toEqual(['c']);
    expect(model.isPrerequisiteSelected('a')).toBe(false);

    connection.setPrerequisites.mockRejectedValueOnce(
      new PracticeWriteError('Prerequisite update would create a cycle', 'refused', {
        domainCode: 'learning.prerequisite_cycle',
      }),
    );
    await model.savePrerequisites();
    expect(connection.setPrerequisites).toHaveBeenCalledWith('b', ['c']);
    expect(model.prerequisiteError).toBe(PREREQUISITE_CYCLE_MESSAGE);
    expect(model.prerequisiteError).not.toContain('Prerequisite update');
    expect(model.prerequisiteDraft).toEqual(['c']);
    expect(model.savingPrerequisites).toBe(false);
    expect(connection.refresh).not.toHaveBeenCalled();

    connection.setPrerequisites.mockRejectedValueOnce(
      new PracticeWriteError('Prerequisite concept does not exist', 'refused', {
        domainCode: 'learning.prerequisite_missing',
      }),
    );
    await model.savePrerequisites();
    expect(model.prerequisiteError).toBe(PREREQUISITE_MISSING_MESSAGE);
    expect(model.prerequisiteDraft).toEqual(['c']);

    model.togglePrerequisite('a');
    expect(model.prerequisiteDraft).toEqual(['c', 'a']);
    connection.setPrerequisites.mockImplementationOnce(async (conceptId, prerequisites) => {
      setGraph(
        connection,
        graph.map((concept) =>
          concept.id === conceptId ? { ...concept, prerequisites: [...prerequisites] } : concept,
        ),
      );
    });
    await model.savePrerequisites();
    expect(model.prerequisiteError).toBeNull();
    expect(connection.refresh).toHaveBeenCalledTimes(1);
    expect(model.prerequisiteDraft).toEqual(['c', 'a']);
    expect(model.editingConcept?.prerequisites).toEqual(['c', 'a']);
  });

  test('requires confirmation, refuses removal with dependents and clears the edit on acceptance', async () => {
    const alpha = makeConcept('a', 'Alpha', { topic: 'math' });
    const beta = makeConcept('b', 'Beta', { topic: 'math', prerequisites: ['a'] });
    const { model, connection } = await readyModel([alpha, beta]);
    connection.removeConcept.mockClear();
    connection.refresh.mockClear();

    expect(model.openEdit('a')).toBe(true);
    model.requestRemove('a');
    expect(model.removeConfirmId).toBe('a');
    model.cancelRemove();
    expect(model.removeConfirmId).toBeNull();
    expect(connection.removeConcept).not.toHaveBeenCalled();

    model.requestRemove('a');
    connection.removeConcept.mockRejectedValueOnce(
      new PracticeWriteError('Concept is a prerequisite of another concept', 'refused', {
        domainCode: 'learning.has_dependents',
      }),
    );
    await model.confirmRemove();
    expect(model.removeConfirmId).toBe('a');
    expect(model.removeError).toBe(CONCEPT_HAS_DEPENDENTS_MESSAGE);
    expect(model.editingId).toBe('a');
    expect(model.concepts.map((concept) => concept.id)).toEqual(['a', 'b']);
    expect(model.removing).toBe(false);

    model.cancelRemove();
    expect(model.openEdit('b')).toBe(true);
    model.requestRemove('b');
    connection.removeConcept.mockImplementationOnce(async () => {
      setGraph(connection, [alpha]);
    });
    await model.confirmRemove();
    expect(model.removeConfirmId).toBeNull();
    expect(model.editingId).toBeNull();
    expect(model.creating).toBe(false);
    expect(model.draftTitle).toBe('');
    expect(model.removeError).toBeNull();
    expect(model.concepts.map((concept) => concept.id)).toEqual(['a']);
    expect(connection.refresh).toHaveBeenCalledTimes(1);
  });

  test('refreshes and reconciles an uncertain removal before allowing another attempt', async () => {
    const alpha = makeConcept('a', 'Alpha');
    const beta = makeConcept('b', 'Beta');
    const { model, connection } = await readyModel([alpha, beta]);
    connection.removeConcept.mockClear();
    connection.refresh.mockClear();

    model.openEdit('a');
    model.requestRemove('a');
    connection.removeConcept.mockRejectedValueOnce(
      new PracticeWriteError(
        'The connection closed before the daemon confirmed the save.',
        'uncertain',
      ),
    );
    await model.confirmRemove();
    expect(connection.removeConcept).toHaveBeenCalledTimes(1);
    expect(connection.refresh).toHaveBeenCalledTimes(1);
    expect(model.removeConfirmId).toBe('a');
    expect(model.removeError).toBe(REMOVE_STILL_PRESENT_MESSAGE);
    expect(model.removalUncertain).toBe(false);
    expect(model.removing).toBe(false);
    expect(model.editingId).toBe('a');
    expect(model.concepts.map((concept) => concept.id)).toEqual(['a', 'b']);
    await flush();
    expect(connection.removeConcept).toHaveBeenCalledTimes(1);

    connection.refresh.mockImplementationOnce(() => {
      setGraph(connection, [beta]);
      return Promise.resolve();
    });
    connection.removeConcept.mockRejectedValueOnce(
      new PracticeWriteError(
        'The connection closed before the daemon confirmed the save.',
        'uncertain',
      ),
    );
    await model.confirmRemove();
    expect(connection.removeConcept).toHaveBeenCalledTimes(2);
    expect(connection.refresh).toHaveBeenCalledTimes(2);
    expect(model.removeConfirmId).toBeNull();
    expect(model.removeError).toBeNull();
    expect(model.editingId).toBeNull();
    expect(model.creating).toBe(false);
    expect(model.draftTitle).toBe('');
    expect(model.concepts.map((concept) => concept.id)).toEqual(['b']);
    expect(model.removalUncertain).toBe(false);
    expect(model.removing).toBe(false);
  });

  test('keeps unsaved drafts when the confirmed graph updates live', async () => {
    const alpha = makeConcept('a', 'Alpha', { topic: 'math' });
    const beta = makeConcept('b', 'Beta', { topic: 'math' });
    const { model, connection } = await readyModel([alpha, beta]);

    model.openEdit('a');
    model.updateDraftTitle('My unsaved title');
    model.updateDraftDescription('My unsaved description');
    model.togglePrerequisite('b');

    setGraph(connection, [
      { ...alpha, title: 'Alpha changed elsewhere' },
      beta,
      makeConcept('c', 'Gamma', { topic: 'history' }),
    ]);

    expect(model.groups.map((group) => group.topic)).toEqual(['history', 'math']);
    expect(model.editingConcept?.title).toBe('Alpha changed elsewhere');
    expect(model.draftTitle).toBe('My unsaved title');
    expect(model.draftDescription).toBe('My unsaved description');
    expect(model.prerequisiteDraft).toEqual(['b']);
    expect(model.isPrerequisiteSelected('b')).toBe(true);
  });

  test('shows an unavailable state when the edited concept disappears', async () => {
    const alpha = makeConcept('a', 'Alpha');
    const beta = makeConcept('b', 'Beta');
    const { model, connection } = await readyModel([alpha, beta]);
    connection.updateConcept.mockClear();
    connection.setPrerequisites.mockClear();

    model.openEdit('a');
    model.updateDraftTitle('Draft title');
    setGraph(connection, [beta]);
    expect(model.editUnavailable).toBe(true);
    expect(model.editingConcept).toBeNull();
    expect(model.draftTitle).toBe('Draft title');

    await model.saveConcept();
    expect(connection.updateConcept).not.toHaveBeenCalled();
    expect(model.writeError).toBe(CONCEPT_UNAVAILABLE_MESSAGE);

    await model.savePrerequisites();
    expect(connection.setPrerequisites).not.toHaveBeenCalled();
    expect(model.prerequisiteError).toBe(CONCEPT_UNAVAILABLE_MESSAGE);

    model.closeEditor();
    expect(model.editorOpen).toBe(false);
    expect(model.editingId).toBeNull();
  });

  test('submits one write at a time and ignores duplicate or conflicting actions while pending', async () => {
    const alpha = makeConcept('a', 'Alpha');
    const beta = makeConcept('b', 'Beta');
    const { model, connection } = await readyModel([alpha, beta]);
    connection.updateConcept.mockClear();
    connection.setPrerequisites.mockClear();
    connection.removeConcept.mockClear();
    connection.disconnect.mockClear();

    model.openEdit('a');
    let finishConcept!: () => void;
    connection.updateConcept.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishConcept = resolve;
        }),
    );
    const first = model.saveConcept();
    const duplicate = model.saveConcept();
    expect(duplicate).toBe(first);
    expect(model.savingConcept).toBe(true);
    expect(model.writeInFlight).toBe(true);
    expect(model.canWrite).toBe(false);
    expect(model.openEdit('b')).toBe(false);
    model.openCreate();
    expect(model.creating).toBe(false);
    await model.savePrerequisites();
    expect(connection.setPrerequisites).not.toHaveBeenCalled();
    model.requestRemove('a');
    expect(model.removeConfirmId).toBeNull();
    await model.confirmRemove();
    expect(connection.removeConcept).not.toHaveBeenCalled();
    model.closeEditor();
    expect(model.editingId).toBe('a');
    model.disconnect();
    expect(connection.disconnect).not.toHaveBeenCalled();

    finishConcept();
    await first;
    expect(connection.updateConcept).toHaveBeenCalledTimes(1);
    expect(model.savingConcept).toBe(false);
    expect(model.writeInFlight).toBe(false);
    expect(model.editingId).toBe('a');

    let finishPrerequisites!: () => void;
    connection.setPrerequisites.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishPrerequisites = resolve;
        }),
    );
    const prerequisiteSave = model.savePrerequisites();
    const prerequisiteDuplicate = model.savePrerequisites();
    expect(prerequisiteDuplicate).toBe(prerequisiteSave);
    expect(model.savingPrerequisites).toBe(true);
    await model.saveConcept();
    expect(connection.updateConcept).toHaveBeenCalledTimes(1);
    finishPrerequisites();
    await prerequisiteSave;
    expect(connection.setPrerequisites).toHaveBeenCalledTimes(1);
    expect(model.savingPrerequisites).toBe(false);

    model.requestRemove('a');
    let finishRemove!: () => void;
    connection.removeConcept.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemove = () => {
            setGraph(connection, [beta]);
            resolve();
          };
        }),
    );
    const removal = model.confirmRemove();
    const removalDuplicate = model.confirmRemove();
    expect(removalDuplicate).toBe(removal);
    expect(model.removing).toBe(true);
    model.cancelRemove();
    expect(model.removeConfirmId).toBe('a');
    finishRemove();
    await removal;
    expect(connection.removeConcept).toHaveBeenCalledTimes(1);
    expect(model.removing).toBe(false);
    expect(model.editingId).toBeNull();
  });

  test('explains refused disconnect and replacement connection while a write is pending', async () => {
    const { model, connection } = await readyModel([makeConcept('a', 'Alpha')]);
    connection.connect.mockClear();
    connection.disconnect.mockClear();
    model.openEdit('a');
    const pendingSave = promiseApi.withResolvers();
    connection.updateConcept.mockImplementationOnce(() => pendingSave.promise);
    const saved = model.saveConcept();
    expect(model.writeInFlight).toBe(true);

    model.disconnect();
    expect(connection.disconnect).not.toHaveBeenCalled();
    expect(model.connectError).toBe(PENDING_DISCONNECT_ERROR);

    model.connect();
    expect(connection.connect).not.toHaveBeenCalled();
    expect(model.connectError).toBe(PENDING_CONNECT_ERROR);

    pendingSave.resolve();
    await saved;
    expect(model.writeInFlight).toBe(false);

    connection.disconnect.mockImplementationOnce(() => {
      throw new Error(PENDING_DISCONNECT_ERROR);
    });
    model.disconnect();
    expect(connection.disconnect).toHaveBeenCalledTimes(1);
    expect(model.connectError).toBe(PENDING_DISCONNECT_ERROR);
  });

  test('lists known dependents in the removal confirmation', async () => {
    const alpha = makeConcept('a', 'Alpha');
    const beta = makeConcept('b', 'Beta', { prerequisites: ['a'] });
    const gamma = makeConcept('c', 'Gamma', { prerequisites: ['a'] });
    const delta = makeConcept('d', 'Delta');
    const { model } = await readyModel([alpha, beta, gamma, delta]);
    model.openEdit('a');
    model.requestRemove('a');
    expect(model.removeDependents.map((concept) => concept.id)).toEqual(['b', 'c']);
    model.cancelRemove();
    model.requestRemove('d');
    expect(model.removeDependents).toEqual([]);
  });

  test('keeps vanished selected prerequisites removable instead of stranding the draft', async () => {
    const alpha = makeConcept('a', 'Alpha');
    const beta = makeConcept('b', 'Beta');
    const { model, connection } = await readyModel([alpha, beta]);
    model.openEdit('a');
    model.togglePrerequisite('b');
    expect(model.missingPrerequisiteIds).toEqual([]);

    setGraph(connection, [alpha]);
    expect(model.missingPrerequisiteIds).toEqual(['b']);
    expect(model.isPrerequisiteSelected('b')).toBe(true);

    model.togglePrerequisite('b');
    expect(model.missingPrerequisiteIds).toEqual([]);
    expect(model.prerequisiteDraft).toEqual([]);
  });

  test('marks an uncertain prerequisite save for reconciliation after refresh', async () => {
    const alpha = makeConcept('a', 'Alpha');
    const beta = makeConcept('b', 'Beta');
    const { model, connection } = await readyModel([alpha, beta]);
    connection.setPrerequisites.mockClear();
    connection.refresh.mockClear();
    model.openEdit('a');
    model.togglePrerequisite('b');
    connection.setPrerequisites.mockRejectedValueOnce(
      new PracticeWriteError(
        'The connection closed before the daemon confirmed the save.',
        'uncertain',
      ),
    );

    await model.savePrerequisites();
    expect(connection.setPrerequisites).toHaveBeenCalledTimes(1);
    expect(connection.refresh).toHaveBeenCalledTimes(1);
    expect(model.savingPrerequisites).toBe(false);
    expect(model.prerequisiteDraft).toEqual(['b']);
    expect(model.prerequisiteError).toBe(PREREQUISITE_SAVE_RECONCILE_MESSAGE);
  });

  test('releases an accepted save after refresh failure without claiming inclusion', async () => {
    const { model, connection } = await readyModel([]);
    connection.updateConcept.mockClear();
    connection.refresh.mockClear();
    model.openCreate();
    model.updateDraftTitle('New concept');

    connection.updateConcept.mockResolvedValueOnce(undefined);
    connection.refresh.mockRejectedValueOnce(new Error('Could not refresh the graph.'));
    await model.saveConcept();
    const pendingId = model.pendingCreateId;
    expect(pendingId).not.toBeNull();
    expect(model.creating).toBe(true);
    expect(model.draftTitle).toBe('New concept');
    expect(model.savingConcept).toBe(false);
    expect(model.writeInFlight).toBe(false);
    expect(model.busy).toBe(false);
    expect(model.upsertAccepted).toBe(false);
    expect(model.savedRefreshPending).toBe(true);
    expect(model.canWrite).toBe(false);
    expect(model.emptyGraph).toBe(true);

    connection.refresh.mockImplementationOnce(async () => {
      setGraph(connection, [makeConcept(pendingId ?? 'missing', 'New concept')]);
    });
    await model.retryRefresh();
    expect(model.savedRefreshPending).toBe(false);
    expect(model.canWrite).toBe(true);
    expect(model.creating).toBe(false);
    expect(model.pendingCreateId).toBeNull();
    expect(model.draftTitle).toBe('');
    expect(model.concepts.map((concept) => concept.id)).toEqual([pendingId]);
  });
});
