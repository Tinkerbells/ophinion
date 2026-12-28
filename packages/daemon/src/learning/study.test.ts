import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  ATTEMPT_MODES,
  ATTEMPT_RECORDED_EVENT_TYPE,
  EXERCISE_ASSISTANCE_LEVELS,
  EXERCISE_FORMATS,
  type AttemptInput,
  type ExerciseEvidence,
} from '@ophinion/protocol/learning/descriptor';
import { AttemptRecordedPayloadSchema } from '@ophinion/protocol/learning/schemas';
import { SyncDomainError, SyncSequencer } from '../sync/index.js';
import type { SyncTransactionCommitResult } from '../sync/index.js';
import { exportLearningBackupFromStore, restoreLearningBackup } from './backup.js';
import { LearningCore } from './core.js';
import { studyConfirmationBinding, type ConfirmStudyStepInput } from './study.js';

const t0 = Date.parse('2026-01-01T00:00:00.000Z');
const DAY = 86_400_000;

const dirs: string[] = [];
async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-learning-study-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function acceptedSyncId(result: SyncTransactionCommitResult): number {
  expect(result.status).toBe('accepted');
  if (result.status !== 'accepted') throw new Error('Expected accepted result');
  return result.syncId;
}

function rejectedError(result: SyncTransactionCommitResult): SyncDomainError {
  expect(result.status).toBe('rejected');
  if (result.status !== 'rejected') throw new Error('Expected rejected result');
  if (!(result.error instanceof SyncDomainError)) {
    throw new Error('Expected a SyncDomainError rejection');
  }
  return result.error;
}

async function journalLines(path: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return raw.split('\n').filter((line) => line.length > 0);
}

async function createCore(
  dataDir: string,
  options: {
    now?: () => number;
    planLimit?: number;
    snapshotEvery?: number;
  } = {},
): Promise<LearningCore> {
  let attemptCounter = 0;
  const core = new LearningCore({
    dataDir,
    sequencer: new SyncSequencer(),
    now: options.now ?? (() => t0),
    snapshotEvery: options.snapshotEvery ?? 0,
    ...(options.planLimit !== undefined ? { planLimit: options.planLimit } : {}),
    idFactory: () => `attempt-${++attemptCounter}`,
    onError: () => {},
  });
  await core.init();
  return core;
}

async function addConcept(
  core: LearningCore,
  id: string,
  options: { title?: string; topic?: string } = {},
): Promise<number> {
  return acceptedSyncId(
    await core.commitGraphIntent({
      kind: 'upsertConcept',
      concept: {
        id,
        title: options.title ?? `Concept ${id}`,
        topic: options.topic ?? 'general',
      },
    }),
  );
}

function confirmation(
  stepId: string,
  conceptId: string,
  conceptVersion: string,
  overrides: {
    revision?: number;
    conceptVersion?: string;
    attempt?: Partial<ConfirmStudyStepInput['attempt']>;
  } = {},
): ConfirmStudyStepInput {
  const baseAttempt = {
    conceptId,
    mode: 'recall' as const,
    outcome: 'correct' as const,
    selfExplanation: 'a complete explanation',
    ...overrides.attempt,
  };
  return {
    stepId,
    revision: overrides.revision ?? 1,
    conceptVersion: overrides.conceptVersion ?? conceptVersion,
    attempt: baseAttempt,
  };
}

describe('study step confirmation', () => {
  test('binds an immutable attempt to step, revision and concept version and retries identically', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'a', { title: 'Alpha', topic: 'js' });
    const version = core.studyConceptVersion('a');
    expect(version).toBeTruthy();
    expect(version!.length).toBeLessThanOrEqual(128);
    expect(core.studyConceptVersion('missing')).toBeUndefined();

    const first = await core.confirmStudyStep(
      confirmation('step-1', 'a', version!, {
        revision: 2,
        attempt: { outcome: 'correct', selfExplanation: 'lexical bindings' },
      }),
    );
    const syncId = acceptedSyncId(first);
    expect(core.studyReceipt('step-1')).toEqual({ revision: 2, outcome: 'correct', syncId });
    expect(core.conceptView('a')).toMatchObject({ attemptCount: 1, lastOutcome: 'correct' });

    const linesBefore = await journalLines(core.journalPath);
    // Identical retry returns the original position and appends nothing.
    const retry = await core.confirmStudyStep(
      confirmation('step-1', 'a', version!, {
        revision: 2,
        attempt: { outcome: 'correct', selfExplanation: 'lexical bindings' },
      }),
    );
    expect(acceptedSyncId(retry)).toBe(syncId);
    expect(await journalLines(core.journalPath)).toHaveLength(linesBefore.length);
    expect(core.conceptView('a')).toMatchObject({ attemptCount: 1 });

    // Changed outcome, answer, revision or version conflict without writing evidence.
    for (const changed of [
      confirmation('step-1', 'a', version!, {
        revision: 2,
        attempt: { outcome: 'incorrect', selfExplanation: 'lexical bindings' },
      }),
      confirmation('step-1', 'a', version!, {
        revision: 2,
        attempt: { outcome: 'correct', selfExplanation: 'different answer' },
      }),
      confirmation('step-1', 'a', version!, {
        revision: 3,
        attempt: { outcome: 'correct', selfExplanation: 'lexical bindings' },
      }),
      confirmation('step-1', 'a', `${version!}-other`, {
        revision: 2,
        attempt: { outcome: 'correct', selfExplanation: 'lexical bindings' },
      }),
    ]) {
      const rejected = rejectedError(await core.confirmStudyStep(changed));
      expect(rejected.code).toBe('conflict');
    }
    expect(await journalLines(core.journalPath)).toHaveLength(linesBefore.length);
    expect(core.conceptView('a')).toMatchObject({ attemptCount: 1 });

    const persisted = JSON.parse(linesBefore[linesBefore.length - 1]!) as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const attemptEvent = persisted.events.find(
      (event) => event.type === ATTEMPT_RECORDED_EVENT_TYPE,
    );
    expect(attemptEvent?.payload).toMatchObject({
      stepId: 'step-1',
      stepRevision: 2,
      conceptVersion: version,
      outcome: 'correct',
    });
    await core.close();
  });

  test('binds exercise evidence into confirmations and rejects conflicting changes', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'choice', { title: 'Callbacks', topic: 'js' });
    const version = core.studyConceptVersion('choice')!;
    const exercise: ExerciseEvidence = {
      questionId: 'question-callback-order',
      questionRevision: 2,
      format: 'choice',
      assistance: 'hint',
    };
    const answer = 'callbacks run in registration order after the current stack';

    for (const selfExplanation of [undefined, '   ']) {
      const blank = rejectedError(
        await core.confirmStudyStep(
          confirmation('choice-blank', 'choice', version, {
            attempt: { exercise, selfExplanation },
          }),
        ),
      );
      expect(blank.code).toBe('invalid_request');
      expect(core.studyReceipt('choice-blank')).toBeUndefined();
      expect(core.conceptView('choice')?.attemptCount).toBe(0);
    }

    const syncId = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('choice-recall', 'choice', version, {
          attempt: { exercise, outcome: 'correct', selfExplanation: answer },
        }),
      ),
    );
    expect(core.studyReceipt('choice-recall')).toEqual({
      revision: 1,
      outcome: 'correct',
      syncId,
    });
    expect(core.conceptView('choice')).toMatchObject({ attemptCount: 1, lastOutcome: 'correct' });
    const lines = await journalLines(core.journalPath);
    const persisted = JSON.parse(lines[lines.length - 1]!) as {
      events: Array<{ type: string; payload: Record<string, unknown> }>;
    };
    const attemptEvent = persisted.events.find(
      (event) => event.type === ATTEMPT_RECORDED_EVENT_TYPE,
    );
    expect(attemptEvent?.payload).toMatchObject({
      mode: 'recall',
      stepId: 'choice-recall',
      exercise,
    });

    const retried = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('choice-recall', 'choice', version, {
          attempt: { exercise, outcome: 'correct', selfExplanation: answer },
        }),
      ),
    );
    expect(retried).toBe(syncId);
    expect(await journalLines(core.journalPath)).toHaveLength(lines.length);
    expect(core.conceptView('choice')?.attemptCount).toBe(1);

    for (const changedAttempt of [
      {
        exercise: { ...exercise, questionId: 'question-other' },
        outcome: 'correct' as const,
        selfExplanation: answer,
      },
      {
        exercise: { ...exercise, questionRevision: 3 },
        outcome: 'correct' as const,
        selfExplanation: answer,
      },
      {
        exercise: { ...exercise, format: 'multiChoice' as const },
        outcome: 'correct' as const,
        selfExplanation: answer,
      },
      {
        exercise: { ...exercise, assistance: 'none' as const },
        outcome: 'correct' as const,
        selfExplanation: answer,
      },
      { outcome: 'correct' as const, selfExplanation: answer },
    ]) {
      const rejected = rejectedError(
        await core.confirmStudyStep(
          confirmation('choice-recall', 'choice', version, { attempt: changedAttempt }),
        ),
      );
      expect(rejected.code).toBe('conflict');
      expect(rejected.domainCode).toBe('learning.study_step_conflict');
    }
    expect(await journalLines(core.journalPath)).toHaveLength(lines.length);
    expect(core.conceptView('choice')?.attemptCount).toBe(1);

    const diagnosticSyncId = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('choice-diagnostic', 'choice', version, {
          attempt: {
            mode: 'diagnostic',
            outcome: 'partial',
            selfExplanation: undefined,
            exercise: {
              questionId: 'question-sequence',
              questionRevision: 1,
              format: 'ordering',
              assistance: 'revealed',
            },
          },
        }),
      ),
    );
    expect(core.studyReceipt('choice-diagnostic')).toEqual({
      revision: 1,
      outcome: 'partial',
      syncId: diagnosticSyncId,
    });
    expect(core.conceptView('choice')?.attemptCount).toBe(2);
    await core.close();
  });

  test('accepts every exercise format and assistance level on confirmed diagnostics', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'formats');
    const version = core.studyConceptVersion('formats')!;
    const expected: ExerciseEvidence[] = [];
    let revision = 1;
    for (const format of EXERCISE_FORMATS) {
      for (const assistance of EXERCISE_ASSISTANCE_LEVELS) {
        const exercise: ExerciseEvidence = {
          questionId: `question-${format}-${assistance}`,
          questionRevision: revision,
          format,
          assistance,
        };
        const syncId = acceptedSyncId(
          await core.confirmStudyStep(
            confirmation(`format-${format}-${assistance}`, 'formats', version, {
              attempt: { mode: 'diagnostic', outcome: 'correct', exercise },
            }),
          ),
        );
        expect(core.studyReceipt(`format-${format}-${assistance}`)?.syncId).toBe(syncId);
        expected.push(exercise);
        revision += 1;
      }
    }
    expect(core.conceptView('formats')?.attemptCount).toBe(expected.length);
    const recordedExercises = (await journalLines(core.journalPath)).flatMap((line) => {
      const raw = JSON.parse(line) as {
        events: Array<{ type: string; payload: { exercise?: ExerciseEvidence } }>;
      };
      return raw.events
        .filter((event) => event.type === ATTEMPT_RECORDED_EVENT_TYPE)
        .map((event) => event.payload.exercise);
    });
    expect(recordedExercises).toEqual(expected);
    await core.close();
  });

  test('allows all four attempt modes with exercise provenance and restores them', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    const confirmed: Array<{
      step: ConfirmStudyStepInput;
      syncId: number;
      conceptId: string;
      exercise: ExerciseEvidence;
      attempt: Partial<ConfirmStudyStepInput['attempt']>;
    }> = [];
    let revision = 1;
    for (const mode of ATTEMPT_MODES) {
      const conceptId = `mode-${mode}`;
      await addConcept(core, conceptId);
      const version = core.studyConceptVersion(conceptId)!;
      const exercise: ExerciseEvidence = {
        questionId: `question-${mode}`,
        questionRevision: revision,
        format: EXERCISE_FORMATS[revision % EXERCISE_FORMATS.length]!,
        assistance: EXERCISE_ASSISTANCE_LEVELS[revision % EXERCISE_ASSISTANCE_LEVELS.length]!,
      };
      revision += 1;
      if (mode === 'explain' || mode === 'code_reading') {
        const rejected = rejectedError(
          await core.confirmStudyStep(
            confirmation(`no-exercise-${mode}`, conceptId, version, { attempt: { mode } }),
          ),
        );
        expect(rejected.code).toBe('invalid_request');
        expect(core.studyReceipt(`no-exercise-${mode}`)).toBeUndefined();
      }
      const attempt: Partial<ConfirmStudyStepInput['attempt']> =
        mode === 'recall'
          ? { mode, outcome: 'correct', exercise, selfExplanation: 'recalled reasoning' }
          : { mode, outcome: 'correct', exercise };
      const step = confirmation(`mode-${mode}`, conceptId, version, { attempt });
      const syncId = acceptedSyncId(await core.confirmStudyStep(step));
      expect(core.studyReceipt(step.stepId)).toEqual({
        revision: step.revision,
        outcome: 'correct',
        syncId,
      });
      expect(core.conceptView(conceptId)?.attemptCount).toBe(1);
      expect(acceptedSyncId(await core.confirmStudyStep(step))).toBe(syncId);
      const conflict = rejectedError(
        await core.confirmStudyStep(
          confirmation(step.stepId, conceptId, version, {
            attempt: {
              ...attempt,
              exercise: {
                ...exercise,
                assistance: exercise.assistance === 'none' ? 'hint' : 'none',
              },
            },
          }),
        ),
      );
      expect(conflict.code).toBe('conflict');
      confirmed.push({ step, syncId, conceptId, exercise, attempt });
      await core.compact();
    }
    await core.close();

    const reopened = await createCore(dataDir);
    for (const entry of confirmed) {
      expect(acceptedSyncId(await reopened.confirmStudyStep(entry.step))).toBe(entry.syncId);
      expect(reopened.conceptView(entry.conceptId)?.attemptCount).toBe(1);
      const conflict = rejectedError(
        await reopened.confirmStudyStep(
          confirmation(entry.step.stepId, entry.conceptId, entry.step.conceptVersion, {
            attempt: {
              ...entry.attempt,
              exercise: {
                ...entry.exercise,
                questionRevision: entry.exercise.questionRevision + 1,
              },
            },
          }),
        ),
      );
      expect(conflict.code).toBe('conflict');
    }
    await reopened.close();

    const backupDir = join(await tempDataDir(), 'backup');
    await exportLearningBackupFromStore({ dataDir, destination: backupDir });
    const target = join(await tempDataDir(), 'restored');
    await restoreLearningBackup({ source: backupDir, dataDir: target });
    const restored = await createCore(target);
    for (const entry of confirmed) {
      expect(acceptedSyncId(await restored.confirmStudyStep(entry.step))).toBe(entry.syncId);
      expect(restored.conceptView(entry.conceptId)?.attemptCount).toBe(1);
      const conflict = rejectedError(
        await restored.confirmStudyStep(
          confirmation(entry.step.stepId, entry.conceptId, entry.step.conceptVersion, {
            attempt: {
              ...entry.attempt,
              exercise: {
                ...entry.exercise,
                format: 'choice' === entry.exercise.format ? 'answer' : 'choice',
              },
            },
          }),
        ),
      );
      expect(conflict.code).toBe('conflict');
    }
    await restored.close();
  });

  test('rejects forged exercise evidence on plain recordAttempt intents and transactions', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'forged');
    const linesBefore = await journalLines(core.journalPath);
    const forgedIntent = {
      kind: 'recordAttempt',
      attempt: {
        conceptId: 'forged',
        mode: 'recall',
        outcome: 'correct',
        exercise: {
          questionId: 'forged-question',
          questionRevision: 1,
          format: 'choice',
          assistance: 'none',
        },
      },
    };

    const localRejected = rejectedError(await core.commitAttemptsIntent(forgedIntent));
    expect(localRejected.code).toBe('invalid_request');
    expect(localRejected.domainCode).toBe('learning.invalid_input');
    expect(await journalLines(core.journalPath)).toHaveLength(linesBefore.length);
    expect(core.conceptView('forged')?.attemptCount).toBe(0);

    const request = {
      requestId: 'req-forged',
      clientId: 'client',
      transactionId: 1,
      args: {},
      intent: forgedIntent,
    } as unknown as Parameters<LearningCore['commitAttemptsTransaction']>[0];
    const transactionRejected = rejectedError(await core.commitAttemptsTransaction(request));
    expect(transactionRejected.code).toBe('invalid_request');
    expect(core.conceptView('forged')?.attemptCount).toBe(0);
    const linesAfter = await journalLines(core.journalPath);
    const refusal = JSON.parse(linesAfter[linesAfter.length - 1]!) as {
      outcome?: string;
      events?: unknown[];
    };
    expect(refusal.outcome).toBe('refused');
    expect(refusal.events).toEqual([]);

    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'forged', mode: 'recall', outcome: 'correct' },
      }),
    );
    expect(core.conceptView('forged')?.attemptCount).toBe(1);
    await core.close();
  });

  test('receipt binding compares every exercise provenance field', () => {
    const attempt: ConfirmStudyStepInput['attempt'] = {
      conceptId: 'a',
      mode: 'code_reading',
      outcome: 'correct',
      exercise: {
        questionId: 'question-binding',
        questionRevision: 2,
        format: 'ordering',
        assistance: 'hint',
      },
    };
    const binding = studyConfirmationBinding({
      stepId: 'binding-step',
      revision: 1,
      conceptVersion: 'v1:1',
      attempt,
    });
    for (const exercise of [
      { ...attempt.exercise!, questionId: 'question-other' },
      { ...attempt.exercise!, questionRevision: 3 },
      { ...attempt.exercise!, format: 'multiChoice' as const },
      { ...attempt.exercise!, assistance: 'scaffold' as const },
    ]) {
      expect(
        studyConfirmationBinding({
          stepId: 'binding-step',
          revision: 1,
          conceptVersion: 'v1:1',
          attempt: { ...attempt, exercise },
        }),
      ).not.toBe(binding);
    }
  });

  test('migrates a v1 journal and confirms exercise evidence for a non-legacy mode', async () => {
    const dataDir = await tempDataDir();
    const learningDir = join(dataDir, 'learning');
    await mkdir(learningDir, { recursive: true });
    const v1Concept = {
      schemaVersion: 1,
      seq: 1,
      recordedAt: new Date(t0).toISOString(),
      type: 'concept.upserted',
      payload: { concept: { id: 'legacy', title: 'Legacy', topic: 'general' } },
    };
    const v1Attempt = {
      schemaVersion: 1,
      seq: 2,
      recordedAt: new Date(t0 + 1000).toISOString(),
      type: 'attempt.recorded',
      payload: {
        attemptId: 'legacy-attempt',
        conceptId: 'legacy',
        mode: 'recall',
        outcome: 'correct',
      },
    };
    const v1Journal = `${JSON.stringify(v1Concept)}\n${JSON.stringify(v1Attempt)}\n`;
    await writeFile(join(learningDir, 'journal.jsonl'), v1Journal, 'utf8');

    const core = await createCore(dataDir);
    expect(core.conceptView('legacy')?.attemptCount).toBe(1);
    expect(core.studyReceipt('legacy-step')).toBeUndefined();
    const version = core.studyConceptVersion('legacy')!;
    const exercise: ExerciseEvidence = {
      questionId: 'question-legacy',
      questionRevision: 1,
      format: 'answer',
      assistance: 'hint',
    };
    const step = confirmation('legacy-step', 'legacy', version, {
      attempt: {
        mode: 'code_reading',
        outcome: 'correct',
        selfExplanation: 'predicted callback order',
        exercise,
      },
    });
    const syncId = acceptedSyncId(await core.confirmStudyStep(step));
    expect(core.studyReceipt('legacy-step')).toEqual({
      revision: 1,
      outcome: 'correct',
      syncId,
    });
    expect(core.conceptView('legacy')?.attemptCount).toBe(2);
    const journal = await readFile(core.journalPath, 'utf8');
    expect(journal.startsWith(v1Journal)).toBe(true);
    const backupJournal = join(learningDir, 'pre-upgrade', 'v1', 'journal.jsonl');
    expect(await readFile(backupJournal, 'utf8')).toBe(v1Journal);
    const v2Lines = journal.slice(v1Journal.length).split('\n').filter(Boolean);
    expect(v2Lines).toHaveLength(1);
    const v2 = JSON.parse(v2Lines[0]!) as {
      outcome: string;
      events: Array<{ type: string; payload: { mode: string; exercise?: ExerciseEvidence } }>;
    };
    expect(v2.outcome).toBe('accepted');
    expect(v2.events).toEqual([
      expect.objectContaining({
        type: ATTEMPT_RECORDED_EVENT_TYPE,
        payload: expect.objectContaining({ mode: 'code_reading', exercise }),
      }),
    ]);
    await core.close();

    const reopened = await createCore(dataDir);
    expect(acceptedSyncId(await reopened.confirmStudyStep(step))).toBe(syncId);
    const conflict = rejectedError(
      await reopened.confirmStudyStep(
        confirmation('legacy-step', 'legacy', version, {
          attempt: {
            ...step.attempt,
            exercise: { ...exercise, assistance: 'revealed' },
          },
        }),
      ),
    );
    expect(conflict.code).toBe('conflict');
    expect(await readFile(backupJournal, 'utf8')).toBe(v1Journal);
    expect(await readFile(reopened.journalPath, 'utf8')).toBe(journal);
    expect(reopened.conceptView('legacy')?.attemptCount).toBe(2);
    await reopened.close();
  });

  test('keeps legacy confirmation bindings unchanged when exercise evidence is absent', () => {
    const legacyAttempt: AttemptInput = {
      conceptId: 'a',
      mode: 'recall',
      outcome: 'correct',
      selfExplanation: 'legacy answer',
    };
    expect(
      studyConfirmationBinding({
        stepId: 'legacy-step',
        revision: 1,
        conceptVersion: 'v1:1',
        attempt: legacyAttempt,
      }),
    ).toBe('3607e140426e6de2eeb84435a80ceffb4d30d34c7120588b781f0617628d827e');
    expect(
      studyConfirmationBinding({
        stepId: 'legacy-step',
        revision: 1,
        conceptVersion: 'v1:1',
        attempt: {
          ...legacyAttempt,
          exercise: {
            questionId: 'question-1',
            questionRevision: 1,
            format: 'choice',
            assistance: 'hint',
          },
        },
      }),
    ).not.toBe('3607e140426e6de2eeb84435a80ceffb4d30d34c7120588b781f0617628d827e');
  });

  test('requires a nonblank recall answer while diagnostic text is optional', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'a');
    const version = core.studyConceptVersion('a')!;

    const blank = rejectedError(
      await core.confirmStudyStep(
        confirmation('blank-recall', 'a', version, {
          attempt: { selfExplanation: '   ' },
        }),
      ),
    );
    expect(blank.code).toBe('invalid_request');
    expect(core.studyReceipt('blank-recall')).toBeUndefined();
    expect(core.conceptView('a')?.attemptCount).toBe(0);

    const diagnostic = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('diagnostic', 'a', version, {
          attempt: {
            mode: 'diagnostic',
            outcome: 'correct',
            selfExplanation: undefined,
          },
        }),
      ),
    );
    expect(core.studyReceipt('diagnostic')).toEqual({
      revision: 1,
      outcome: 'correct',
      syncId: diagnostic,
    });
    expect(core.conceptView('a')).toMatchObject({
      mastery: 'mastered',
      masterySource: 'diagnostic',
      attemptCount: 1,
    });

    for (const invalid of [
      confirmation('bad-step', 'a', version, { revision: -1 }),
      confirmation('', 'a', version),
      confirmation('bad-mode', 'a', version, { attempt: { mode: 'explain' } }),
      confirmation('missing-concept', 'missing', version),
    ]) {
      expect((await core.confirmStudyStep(invalid)).status).toBe('rejected');
    }
    expect(core.studyReceipt('bad-step')).toBeUndefined();
    await core.close();
  });

  test('serializes competing confirmations so at most one outcome wins', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'a');
    const version = core.studyConceptVersion('a')!;
    const linesBefore = (await journalLines(core.journalPath)).length;

    const [left, right] = await Promise.all([
      core.confirmStudyStep(
        confirmation('race', 'a', version, {
          attempt: { outcome: 'correct', selfExplanation: 'first client' },
        }),
      ),
      core.confirmStudyStep(
        confirmation('race', 'a', version, {
          attempt: { outcome: 'incorrect', selfExplanation: 'second client' },
        }),
      ),
    ]);
    const results = [left, right];
    expect(results.filter((result) => result.status === 'accepted')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    const winner = results.find((result) => result.status === 'accepted');
    if (!winner || winner.status !== 'accepted') throw new Error('Expected a winner');
    const receipt = core.studyReceipt('race');
    expect(receipt?.syncId).toBe(winner.syncId);
    expect(core.conceptView('a')?.attemptCount).toBe(1);
    expect(await journalLines(core.journalPath)).toHaveLength(linesBefore + 1);
    await core.close();
  });

  test('invalidates stale versions after removal, recreation and concept replacement', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'c', { title: 'Original', topic: 'topic' });
    const originalVersion = core.studyConceptVersion('c')!;

    acceptedSyncId(await core.commitGraphIntent({ kind: 'removeConcept', conceptId: 'c' }));
    expect(core.studyConceptVersion('c')).toBeUndefined();
    expect(
      rejectedError(
        await core.confirmStudyStep(
          confirmation('removed', 'c', originalVersion, {
            attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
          }),
        ),
      ).domainCode,
    ).toBe('learning.concept_missing');
    expect(core.studyReceipt('removed')).toBeUndefined();

    await addConcept(core, 'c', { title: 'Original', topic: 'topic' });
    const recreatedVersion = core.studyConceptVersion('c')!;
    expect(recreatedVersion).not.toBe(originalVersion);
    const stale = rejectedError(
      await core.confirmStudyStep(
        confirmation('recreated-stale', 'c', originalVersion, {
          attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
        }),
      ),
    );
    expect(stale.code).toBe('conflict');
    expect(stale.domainCode).toBe('learning.concept_version_mismatch');
    expect(core.studyReceipt('recreated-stale')).toBeUndefined();
    expect(core.conceptView('c')?.attemptCount).toBe(0);

    const accepted = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('recreated', 'c', recreatedVersion, {
          attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
        }),
      ),
    );
    expect(core.studyReceipt('recreated')).toEqual({
      revision: 1,
      outcome: 'correct',
      syncId: accepted,
    });

    // Editing the concept replaces its version for new steps, while the confirmed receipt retries.
    await addConcept(core, 'c', { title: 'Edited', topic: 'topic' });
    const editedVersion = core.studyConceptVersion('c')!;
    expect(editedVersion).not.toBe(recreatedVersion);
    expect(
      rejectedError(
        await core.confirmStudyStep(
          confirmation('edited', 'c', recreatedVersion, {
            attempt: { outcome: 'partial', selfExplanation: 'answer' },
          }),
        ),
      ).domainCode,
    ).toBe('learning.concept_version_mismatch');
    expect(
      acceptedSyncId(
        await core.confirmStudyStep(
          confirmation('recreated', 'c', recreatedVersion, {
            attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
          }),
        ),
      ),
    ).toBe(accepted);
    await core.close();
  });

  test('recovers the original sync position after restart, compaction and backup restore', async () => {
    const source = await tempDataDir();
    const core = await createCore(source);
    await addConcept(core, 'd');
    const version = core.studyConceptVersion('d')!;
    const answeredAt = new Date(t0 + 5000).toISOString();
    const exercise: ExerciseEvidence = {
      questionId: 'question-persist',
      questionRevision: 4,
      format: 'multiChoice',
      assistance: 'scaffold',
    };
    const syncId = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('persist', 'd', version, {
          revision: 3,
          attempt: { outcome: 'partial', selfExplanation: 'partial answer', answeredAt, exercise },
        }),
      ),
    );
    await core.compact();
    const snapshotRaw = JSON.parse(await readFile(core.snapshotPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(snapshotRaw.stepReceipts).toEqual([
      expect.objectContaining({
        stepId: 'persist',
        revision: 3,
        outcome: 'partial',
        syncId,
      }),
    ]);
    const lineCount = (await journalLines(core.journalPath)).length;
    await core.close();

    const backupDir = join(await tempDataDir(), 'backup');
    await exportLearningBackupFromStore({ dataDir: source, destination: backupDir });
    const target = join(await tempDataDir(), 'restored');

    const reopened = await createCore(source);
    expect(reopened.studyReceipt('persist')).toEqual({
      revision: 3,
      outcome: 'partial',
      syncId,
    });
    const retried = await reopened.confirmStudyStep(
      confirmation('persist', 'd', version, {
        revision: 3,
        attempt: { outcome: 'partial', selfExplanation: 'partial answer', answeredAt, exercise },
      }),
    );
    expect(acceptedSyncId(retried)).toBe(syncId);
    expect(await journalLines(reopened.journalPath)).toHaveLength(lineCount);
    expect(reopened.conceptView('d')?.attemptCount).toBe(1);
    const nextSyncId = acceptedSyncId(
      await reopened.confirmStudyStep(
        confirmation('next-step', 'd', version, {
          attempt: { outcome: 'correct', selfExplanation: 'second step' },
        }),
      ),
    );
    expect(nextSyncId).toBeGreaterThan(syncId);
    await reopened.close();

    const restored = await restoreLearningBackup({ source: backupDir, dataDir: target });
    expect(restored.maxSyncId).toBeGreaterThanOrEqual(syncId);
    const afterRestore = await createCore(target);
    expect(afterRestore.studyReceipt('persist')).toEqual({
      revision: 3,
      outcome: 'partial',
      syncId,
    });
    const afterRestoreLines = (await journalLines(afterRestore.journalPath)).length;
    const restoredRetry = await afterRestore.confirmStudyStep(
      confirmation('persist', 'd', version, {
        revision: 3,
        attempt: { outcome: 'partial', selfExplanation: 'partial answer', answeredAt, exercise },
      }),
    );
    expect(acceptedSyncId(restoredRetry)).toBe(syncId);
    expect(await journalLines(afterRestore.journalPath)).toHaveLength(afterRestoreLines);
    expect(afterRestore.conceptView('d')?.attemptCount).toBe(1);
    const restoredConflict = rejectedError(
      await afterRestore.confirmStudyStep(
        confirmation('persist', 'd', version, {
          revision: 3,
          attempt: {
            outcome: 'partial',
            selfExplanation: 'partial answer',
            answeredAt,
            exercise: { ...exercise, assistance: 'hint' },
          },
        }),
      ),
    );
    expect(restoredConflict.code).toBe('conflict');
    expect(restoredConflict.domainCode).toBe('learning.study_step_conflict');
    expect(await journalLines(afterRestore.journalPath)).toHaveLength(afterRestoreLines);
    expect(afterRestore.conceptView('d')?.attemptCount).toBe(1);
    await afterRestore.close();
  });

  test('loads old attempts without step metadata and accepts new study steps afterward', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'legacy');
    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'legacy', mode: 'recall', outcome: 'incorrect' },
      }),
    );
    await core.compact();
    await core.close();

    const reopened = await createCore(dataDir);
    expect(reopened.studyReceipt('anything')).toBeUndefined();
    expect(reopened.conceptView('legacy')?.attemptCount).toBe(1);
    const version = reopened.studyConceptVersion('legacy')!;
    const syncId = acceptedSyncId(
      await reopened.confirmStudyStep(
        confirmation('new-step', 'legacy', version, {
          attempt: { outcome: 'partial', selfExplanation: 'after upgrade' },
        }),
      ),
    );
    expect(reopened.studyReceipt('new-step')).toEqual({
      revision: 1,
      outcome: 'partial',
      syncId,
    });
    expect(reopened.conceptView('legacy')?.attemptCount).toBe(2);
    const linesBeforeRetry = (await journalLines(reopened.journalPath)).length;
    await reopened.close();

    const reopenedAgain = await createCore(dataDir);
    const retried = await reopenedAgain.confirmStudyStep(
      confirmation('new-step', 'legacy', version, {
        attempt: { outcome: 'partial', selfExplanation: 'after upgrade' },
      }),
    );
    expect(acceptedSyncId(retried)).toBe(syncId);
    expect(await journalLines(reopenedAgain.journalPath)).toHaveLength(linesBeforeRetry);
    expect(reopenedAgain.conceptView('legacy')?.attemptCount).toBe(2);
    await reopenedAgain.close();
  });

  test('refuses recall on a locked unseen concept while diagnostics remain allowed', async () => {
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir);
    await addConcept(core, 'base');
    await addConcept(core, 'advanced');
    acceptedSyncId(
      await core.commitGraphIntent({
        kind: 'setPrerequisites',
        conceptId: 'advanced',
        prerequisites: ['base'],
      }),
    );
    expect(core.studyEligible('advanced')).toBe(false);
    expect(core.studyEligible('missing')).toBe(false);
    const version = core.studyConceptVersion('advanced')!;
    const locked = rejectedError(
      await core.confirmStudyStep(confirmation('locked-recall', 'advanced', version)),
    );
    expect(locked.code).toBe('conflict');
    expect(locked.domainCode).toBe('learning.concept_locked');
    expect(core.studyReceipt('locked-recall')).toBeUndefined();
    expect(core.conceptView('advanced')?.attemptCount).toBe(0);

    acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('locked-diagnostic', 'advanced', version, {
          attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
        }),
      ),
    );
    expect(core.studyReceipt('locked-diagnostic')?.outcome).toBe('correct');
    expect(core.studyEligible('advanced')).toBe(false);
    await core.close();
  });

  test('rejects a competing recall step once the concept moves out of eligibility', async () => {
    let now = t0;
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir, { now: () => now });
    await addConcept(core, 'concept');
    const version = core.studyConceptVersion('concept')!;
    expect(core.studyEligible('concept')).toBe(true);

    const firstSyncId = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('session-a-step', 'concept', version, {
          attempt: { outcome: 'correct', selfExplanation: 'first session' },
        }),
      ),
    );
    expect(core.studyEligible('concept')).toBe(false);
    const competing = rejectedError(
      await core.confirmStudyStep(
        confirmation('session-b-step', 'concept', version, {
          attempt: { outcome: 'correct', selfExplanation: 'competing session' },
        }),
      ),
    );
    expect(competing.code).toBe('conflict');
    expect(competing.domainCode).toBe('learning.concept_not_eligible');
    expect(core.studyReceipt('session-b-step')).toBeUndefined();
    expect(core.conceptView('concept')?.attemptCount).toBe(1);

    now = t0 + DAY;
    expect(core.studyEligible('concept')).toBe(true);
    const laterSyncId = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('session-b-step', 'concept', version, {
          attempt: { outcome: 'correct', selfExplanation: 'due review' },
        }),
      ),
    );
    expect(laterSyncId).toBeGreaterThan(firstSyncId);
    expect(core.studyReceipt('session-b-step')).toEqual({
      revision: 1,
      outcome: 'correct',
      syncId: laterSyncId,
    });

    // Diagnostic confirmation bypasses scheduler eligibility.
    await addConcept(core, 'mastered');
    const masteredVersion = core.studyConceptVersion('mastered')!;
    acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('mastered-diagnostic-1', 'mastered', masteredVersion, {
          attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
        }),
      ),
    );
    expect(core.studyEligible('mastered')).toBe(false);
    expect(
      rejectedError(
        await core.confirmStudyStep(confirmation('mastered-recall', 'mastered', masteredVersion)),
      ).domainCode,
    ).toBe('learning.concept_not_eligible');
    acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('mastered-diagnostic-2', 'mastered', masteredVersion, {
          attempt: { mode: 'diagnostic', outcome: 'correct', selfExplanation: undefined },
        }),
      ),
    );
    await core.close();
  });

  test('keeps due reviews outside the bounded plan eligible for confirmation', async () => {
    let now = t0;
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir, { now: () => now, planLimit: 1 });
    await addConcept(core, 'a');
    await addConcept(core, 'b');
    for (const conceptId of ['a', 'b']) {
      acceptedSyncId(
        await core.commitAttemptsIntent({
          kind: 'recordAttempt',
          attempt: { conceptId, mode: 'recall', outcome: 'correct' },
        }),
      );
    }
    now = t0 + DAY;
    const plan = core.plan();
    expect(plan.items).toHaveLength(1);
    const topId = plan.items[0]!.conceptId;
    const outsideId = topId === 'a' ? 'b' : 'a';
    expect(core.studyEligible(outsideId)).toBe(true);
    const version = core.studyConceptVersion(outsideId)!;
    const syncId = acceptedSyncId(
      await core.confirmStudyStep(
        confirmation('outside-top-n', outsideId, version, {
          attempt: { outcome: 'correct', selfExplanation: 'due review outside limit' },
        }),
      ),
    );
    expect(core.studyReceipt('outside-top-n')).toEqual({
      revision: 1,
      outcome: 'correct',
      syncId,
    });
    expect(core.studyEligible(outsideId)).toBe(false);
    await core.close();
  });
});

describe('study plan filtering', () => {
  test('filters review-only and excluded topics before applying the plan limit', async () => {
    let now = t0;
    const dataDir = await tempDataDir();
    const core = await createCore(dataDir, { now: () => now, planLimit: 2 });
    await addConcept(core, 'r1', { topic: 'alpha' });
    await addConcept(core, 'r2', { topic: 'beta' });
    await addConcept(core, 'relearn', { topic: 'gamma' });
    await addConcept(core, 'n1', { topic: 'alpha' });
    await addConcept(core, 'n2', { topic: 'beta' });

    now = t0;
    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'r1', mode: 'recall', outcome: 'correct' },
      }),
    );
    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'r2', mode: 'recall', outcome: 'correct' },
      }),
    );
    acceptedSyncId(
      await core.commitAttemptsIntent({
        kind: 'recordAttempt',
        attempt: { conceptId: 'relearn', mode: 'recall', outcome: 'incorrect' },
      }),
    );
    now = t0 + DAY;

    const reviews = core.studyPlan({ reviewOnly: true, excludeTopics: [] });
    expect(reviews).toHaveLength(2);
    expect(reviews.map((item) => item.reason)).toEqual(['review', 'review']);
    expect(reviews.map((item) => item.position)).toEqual([1, 2]);
    expect(reviews.map((item) => item.conceptId).sort()).toEqual(['r1', 'r2']);

    const filtered = core.studyPlan({ reviewOnly: true, excludeTopics: ['alpha'] });
    expect(filtered.map((item) => item.conceptId)).toEqual(['r2']);

    const mixed = core.studyPlan({ reviewOnly: false, excludeTopics: ['alpha'] });
    expect(mixed).toHaveLength(2);
    expect(mixed.some((item) => item.topic === 'alpha')).toBe(false);
    expect(mixed[0]).toMatchObject({ conceptId: 'relearn', reason: 'relearn', position: 1 });
    expect(mixed[1]).toMatchObject({ conceptId: 'r2', reason: 'review', position: 2 });
    await core.close();

    const emptyDir = await tempDataDir();
    const emptyCore = await createCore(emptyDir, { now: () => t0 + DAY });
    await addConcept(emptyCore, 'only-new', { topic: 'alpha' });
    expect(emptyCore.studyPlan({ reviewOnly: true, excludeTopics: [] })).toEqual([]);
    expect(emptyCore.studyPlan({ reviewOnly: true, excludeTopics: ['alpha'] })).toEqual([]);
    expect(
      emptyCore
        .studyPlan({ reviewOnly: false, excludeTopics: ['alpha'] })
        .map((item) => item.conceptId),
    ).toEqual([]);
    await emptyCore.close();
  });
});

describe('study step attempt schema', () => {
  test('accepts old payloads and complete step metadata, rejects partial metadata', () => {
    const oldPayload = {
      attemptId: 'attempt-1',
      conceptId: 'a',
      mode: 'recall',
      outcome: 'correct',
    };
    expect(AttemptRecordedPayloadSchema.safeParse(oldPayload).success).toBe(true);
    expect(
      AttemptRecordedPayloadSchema.safeParse({
        ...oldPayload,
        stepId: 'step-1',
        stepRevision: 1,
        conceptVersion: 'v1:1',
      }).success,
    ).toBe(true);
    expect(
      AttemptRecordedPayloadSchema.safeParse({
        ...oldPayload,
        stepId: 'step-1',
      }).success,
    ).toBe(false);
    expect(
      AttemptRecordedPayloadSchema.safeParse({
        ...oldPayload,
        stepId: 'step-1',
        stepRevision: -1,
        conceptVersion: 'v1:1',
      }).success,
    ).toBe(false);
  });
});
