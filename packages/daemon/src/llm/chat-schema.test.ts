import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  TUTOR_RESPONSE_TEXT,
  learningAnswer,
  learningDocumentText,
  type ChatTurn,
  type ExerciseActivity,
  type LearningDocument,
  type StudyStep,
  type TutorPresentEffect,
} from '@ophinion/protocol/llm';
import { DatabaseSchemaTooNewError, openDaemonDatabase } from '../database/index.js';
import { ChatSessionStore, chatSessionsModule } from './chat-store.js';

const choiceDocument: LearningDocument = {
  version: 1,
  occurrenceId: 'occurrence-reopen',
  blocks: [
    { id: 'markdown-reopen', kind: 'markdown', text: 'Which term grows more slowly?' },
    {
      id: 'choice-reopen',
      kind: 'choice',
      label: 'Choose one',
      options: [
        { id: 'opt-linear', label: '$n$' },
        { id: 'opt-log', label: '$\\log n$' },
      ],
    },
    { id: 'submit-reopen', kind: 'submit' },
  ],
};

function studyStep(id: string, sessionId: string, overrides: Partial<StudyStep> = {}): StudyStep {
  return {
    id,
    sessionId,
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop steps',
    topic: 'javascript',
    prompt: 'Explain the event loop order.',
    mode: 'recall',
    reason: 'new',
    phase: 'explaining',
    revision: 1,
    revealed: false,
    ...overrides,
  };
}

test('upgrades a populated version one database, preserves activity order and reopens without replaying migrations', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-chat-'));
  const path = join(directory, 'daemon.db');
  const v1 = { ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 1) };
  const start = Date.UTC(2099, 0, 1);
  const initial = await openDaemonDatabase({ path, modules: [v1] });
  try {
    initial.write((sql) => {
      sql.run(
        `INSERT INTO chat_sessions (id,title,model_id,created_at,updated_at,last_activity_at,next_seq)
               VALUES ('prior','Prior','provider/model',?,?,?,3)`,
        start,
        start,
        start,
      );
      sql.run(
        `INSERT INTO chat_turns (session_id,turn_id,status,learner_message_id,assistant_message_id,model_id,committed_at)
               VALUES ('prior','t','completed','q','a','provider/model',?)`,
        start,
      );
      sql.run(
        `INSERT INTO chat_messages (session_id,seq,id,turn_id,role,text,created_at,truncated)
               VALUES ('prior',1,'q','t','learner','Question',?,0),('prior',2,'a','t','assistant','Answer',?,0)`,
        start,
        start,
      );
    });
    initial.close();
    const upgraded = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
    let branchId: string;
    let studySessionId: string;
    try {
      const backups = await readdir(join(directory, 'pre-upgrade'));
      expect(backups.filter((name) => name.endsWith('.db'))).toHaveLength(1);
      const store = new ChatSessionStore(upgraded);
      const branch = store.fork({ sessionId: 'prior', messageId: 'a' });
      branchId = branch.id;
      const stopped = {
        chat: {
          sessionId: branchId,
          turnId: 'stopped',
          learnerMessageId: 'q2',
          assistantMessageId: 'a2',
          modelId: 'provider/model',
          create: false,
        },
        learnerText: 'Follow up',
        assistantText: 'Partial',
        stopped: true,
      };
      expect(store.commit(stopped).inserted).toBe(true);
      expect(store.commit(stopped).inserted).toBe(false);
      expect(Date.parse(branch.lastActivityAt)).toBeGreaterThan(start);

      // A session created by its first study card omits model selection and keeps ordered seqs.
      const step = studyStep('step-upgrade', 'study-first');
      const saved = store.saveStudyStep(step, 'start-1');
      studySessionId = saved.session.id;
      expect(saved.session).toMatchObject({
        id: 'study-first',
        title: 'Event loop steps',
        busy: false,
        activeStepId: 'step-upgrade',
      });
      expect(saved.session.modelId).toBeUndefined();
      expect(saved.message).toMatchObject({
        id: 'step-upgrade',
        turnId: 'step-upgrade',
        seq: 1,
        role: 'study',
        text: 'Event loop steps',
        step: { phase: 'explaining', revision: 1 },
      });
      expect(store.transcript('study-first').messages.map(({ seq, role }) => [seq, role])).toEqual([
        [1, 'study'],
      ]);
      // Model turns still require a model id.
      expect(() =>
        store.commit({
          chat: { ...stopped.chat, sessionId: studySessionId, create: false } as ChatTurn,
          learnerText: 'follow',
          assistantText: 'reply',
          stopped: false,
        }),
      ).not.toThrow();
      const missingModel = { ...stopped.chat, sessionId: studySessionId } as Record<
        string,
        unknown
      >;
      delete missingModel.modelId;
      expect(() => store.assertTurnAvailable(missingModel as unknown as ChatTurn)).toThrowError(
        expect.objectContaining({ code: 'invalid_request' }),
      );

      // The rebuilt parent/child tables keep ordering, uniqueness and cascades intact.
      const priorTranscript = store.transcript('prior', { direction: 'tail', limit: 1 });
      expect(priorTranscript.messages.map(({ seq }) => seq)).toEqual([2]);
      const olderPrior = store.transcript('prior', {
        direction: 'before',
        cursor: priorTranscript.messages[0]!.seq,
      });
      expect(olderPrior.messages.map(({ seq }) => seq)).toEqual([1]);
      expect(store.delete('prior')).toBe(true);
      expect(
        upgraded.read((sql) =>
          sql.get("SELECT 1 AS present FROM chat_messages WHERE session_id='prior'"),
        ),
      ).toBeUndefined();
      expect(
        upgraded.read((sql) =>
          sql.get("SELECT 1 AS present FROM chat_turns WHERE session_id='prior'"),
        ),
      ).toBeUndefined();
    } finally {
      upgraded.close();
    }
    const reopened = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
    try {
      const store = new ChatSessionStore(reopened);
      expect(store.get('prior')).toBeUndefined();
      expect(store.get(studySessionId)).toMatchObject({
        id: 'study-first',
        activeStepId: 'step-upgrade',
      });
      expect(store.transcript(branchId).messages.map((message) => message.text)).toEqual([
        'Question',
        'Answer',
        'Follow up',
        'Partial',
      ]);
      expect(store.history(branchId)).toEqual([
        { role: 'user', content: 'Question' },
        { role: 'assistant', content: 'Answer' },
        { role: 'user', content: 'Follow up' },
      ]);
      expect(
        store.committedTurn({
          sessionId: branchId,
          turnId: 'stopped',
          learnerMessageId: 'q2',
          assistantMessageId: 'a2',
          modelId: 'provider/model',
          create: false,
        })?.[1],
      ).toMatchObject({ text: 'Partial', status: 'stopped' });
      expect(store.getStudyStep('step-upgrade')).toMatchObject({
        id: 'step-upgrade',
        sessionId: 'study-first',
        phase: 'explaining',
      });
      expect(
        reopened.read((sql) =>
          sql.get(
            "SELECT version, min_reader_version FROM schema_versions WHERE module='chat-sessions'",
          ),
        ),
      ).toEqual({
        version: chatSessionsModule.migrations.length,
        min_reader_version: chatSessionsModule.migrations.length,
      });
    } finally {
      reopened.close();
    }
    // Readers that predate study cards or tutor effects refuse the upgraded database untouched.
    await expect(
      openDaemonDatabase({
        path,
        modules: [{ ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 2) }],
      }),
    ).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);
    await expect(
      openDaemonDatabase({
        path,
        modules: [{ ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 4) }],
      }),
    ).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);
    await expect(
      openDaemonDatabase({
        path,
        modules: [{ ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 5) }],
      }),
    ).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);
  } finally {
    initial.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('adds selection columns to existing study rows and keeps legacy rows readable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-chat-selection-'));
  const path = join(directory, 'daemon.db');
  const v6 = { ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 6) };
  const initial = await openDaemonDatabase({ path, modules: [v6] });
  try {
    initial.write((sql) => {
      sql.run(
        `INSERT INTO chat_sessions
        (id,title,model_id,created_at,updated_at,last_activity_at,next_seq)
        VALUES ('legacy-session','Legacy',NULL,1000,1000,1000,2)`,
      );
      sql.run(
        `INSERT INTO chat_study_steps
        (session_id,id,seq,turn_id,concept_id,concept_version,title,topic,prompt,mode,reason,
         phase,revision,answer,revealed,reference,outcome,sync_id,read_only,tutor_request,
         created_at,updated_at)
        VALUES ('legacy-session','legacy-step',1,'legacy-step','concept-1','v1','Event loop',
         'javascript','Explain the loop.','recall','new','explaining',1,NULL,0,NULL,NULL,NULL,0,
         NULL,1000,1000)`,
      );
      sql.run(
        `INSERT INTO chat_study_revisions
        (session_id,step_id,revision,phase,answer,revealed,reference,outcome,sync_id,created_at,
         concept_version,tutor_request)
        VALUES ('legacy-session','legacy-step',1,'explaining',NULL,0,NULL,NULL,NULL,1000,'v1',NULL)`,
      );
    });
  } finally {
    initial.close();
  }
  const reopened = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    const store = new ChatSessionStore(reopened);
    const legacy = store.getStudyStep('legacy-step');
    expect(legacy).toMatchObject({
      id: 'legacy-step',
      sessionId: 'legacy-session',
      phase: 'explaining',
      revision: 1,
    });
    expect(legacy).not.toHaveProperty('selection');
    const transcript = store.transcript('legacy-session');
    expect(transcript.messages.map(({ role }) => role)).toEqual(['study']);
    const legacyCard = transcript.messages[0];
    if (legacyCard?.role !== 'study') throw new Error('expected legacy study card');
    expect(legacyCard.step).not.toHaveProperty('selection');
    expect(
      reopened.read((sql) =>
        sql.get(
          "SELECT version, min_reader_version FROM schema_versions WHERE module='chat-sessions'",
        ),
      ),
    ).toEqual({
      version: chatSessionsModule.migrations.length,
      min_reader_version: chatSessionsModule.migrations.length,
    });
  } finally {
    reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('adds exercise columns to existing study rows with a pre-upgrade backup and legacy readability', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-chat-exercise-'));
  const path = join(directory, 'daemon.db');
  const v7 = { ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 7) };
  const initial = await openDaemonDatabase({ path, modules: [v7] });
  try {
    initial.write((sql) => {
      sql.run(
        `INSERT INTO chat_sessions
        (id,title,model_id,created_at,updated_at,last_activity_at,next_seq)
        VALUES ('legacy-exercise-session','Legacy',NULL,1000,1000,1000,2)`,
      );
      sql.run(
        `INSERT INTO chat_study_steps
        (session_id,id,seq,turn_id,concept_id,concept_version,title,topic,prompt,mode,reason,
         phase,revision,answer,revealed,reference,outcome,sync_id,read_only,tutor_request,
         selection,created_at,updated_at)
        VALUES ('legacy-exercise-session','legacy-exercise-step',1,'legacy-exercise-step',
         'concept-1','v1','Event loop','javascript','Explain the loop.','recall','new',
         'explaining',1,NULL,0,NULL,NULL,NULL,0,NULL,NULL,1000,1000)`,
      );
      sql.run(
        `INSERT INTO chat_study_revisions
        (session_id,step_id,revision,phase,answer,revealed,reference,outcome,sync_id,created_at,
         concept_version,tutor_request,selection)
        VALUES ('legacy-exercise-session','legacy-exercise-step',1,'explaining',NULL,0,NULL,NULL,
         NULL,1000,'v1',NULL,NULL)`,
      );
    });
  } finally {
    initial.close();
  }
  const exerciseDocument: LearningDocument = {
    version: 1,
    occurrenceId: 'upgrade-exercise-occurrence',
    blocks: [
      { id: 'upgrade-exercise-markdown', kind: 'markdown', text: 'Explain the loop.' },
      { id: 'upgrade-exercise-answer', kind: 'answer', label: 'Your answer' },
      { id: 'upgrade-exercise-submit', kind: 'submit' },
    ],
  };
  const exercise: ExerciseActivity = {
    kind: 'practice',
    stage: 'answer',
    items: [
      {
        questionId: 'upgrade-question',
        questionRevision: 1,
        conceptId: 'concept-1',
        conceptVersion: 'v1',
        title: 'Event loop',
        mode: 'recall',
        format: 'answer',
        origin: 'manual',
        repeat: false,
        document: exerciseDocument,
        reasoning: ['Why?'],
        reasons: [],
        assistance: 'none',
      },
    ],
    index: 0,
    part: 0,
  };
  const exerciseStep: StudyStep = {
    id: 'upgrade-exercise-step',
    sessionId: 'upgrade-exercise-session',
    conceptId: 'concept-1',
    conceptVersion: 'v1',
    title: 'Event loop',
    topic: 'javascript',
    prompt: 'Practice: event loop',
    mode: 'recall',
    reason: 'new',
    phase: 'awaiting_answer',
    revision: 1,
    revealed: false,
    exercise,
  };
  const reopened = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    expect(
      (await readdir(join(directory, 'pre-upgrade'))).filter((name) => name.endsWith('.db')),
    ).toHaveLength(1);
    const store = new ChatSessionStore(reopened);
    const legacy = store.getStudyStep('legacy-exercise-step');
    expect(legacy).toMatchObject({
      id: 'legacy-exercise-step',
      sessionId: 'legacy-exercise-session',
      phase: 'explaining',
      revision: 1,
    });
    expect(legacy).not.toHaveProperty('exercise');
    store.saveStudyStep(exerciseStep, 'op-upgrade-exercise', undefined, 'upgrade-exercise');
    expect(store.getStudyStep('upgrade-exercise-step')?.exercise).toEqual(exercise);
  } finally {
    reopened.close();
  }
  const verified = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    const store = new ChatSessionStore(verified);
    expect(store.getStudyStep('legacy-exercise-step')).not.toHaveProperty('exercise');
    expect(store.getStudyStep('upgrade-exercise-step')?.exercise).toEqual(exercise);
    expect(
      verified.read((sql) =>
        sql.get(
          "SELECT version, min_reader_version FROM schema_versions WHERE module='chat-sessions'",
        ),
      ),
    ).toEqual({
      version: chatSessionsModule.migrations.length,
      min_reader_version: chatSessionsModule.migrations.length,
    });
  } finally {
    verified.close();
  }
  await expect(
    openDaemonDatabase({
      path,
      modules: [{ ...chatSessionsModule, migrations: chatSessionsModule.migrations.slice(0, 7) }],
    }),
  ).rejects.toBeInstanceOf(DatabaseSchemaTooNewError);
  await rm(directory, { recursive: true, force: true });
});

test('persists documents and selection snapshots across reopen and claim', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-chat-document-'));
  const path = join(directory, 'daemon.db');
  const modelId = 'local%2Fprovider/org/model';
  const session = 'document-restart';
  const derived = learningAnswer(choiceDocument, ['opt-log']);
  if (derived === undefined) throw new Error('expected derived answer');
  const first = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    const store = new ChatSessionStore(first);
    const turn: ChatTurn = {
      sessionId: session,
      turnId: 'turn-document',
      learnerMessageId: 'learner-document',
      assistantMessageId: 'assistant-document',
      modelId,
      create: true,
      tutor: { intent: 'conversation' },
    };
    const step = studyStep('step-document-restart', session, {
      prompt: 'Which term grows more slowly?',
      phase: 'awaiting_answer',
      tutorRequest: {
        messageId: turn.assistantMessageId,
        callId: 'call-document',
        modelId,
        document: choiceDocument,
      },
    });
    const effect: TutorPresentEffect = {
      kind: 'present',
      stepId: step.id,
      revision: 1,
      mode: 'question',
      text: 'Which term grows more slowly?',
      question: step.prompt,
      assisted: false,
    };
    store.commit({
      chat: turn,
      learnerText: 'Ask about growth rates.',
      assistantText: 'Which term grows more slowly?',
      stopped: false,
      tutor: { effect, step },
    });
    const answered: StudyStep = {
      ...step,
      phase: 'discussing',
      revision: 2,
      answer: derived,
      selection: ['opt-log'],
    };
    const binding = JSON.stringify(['answer', step.id, 1, derived, null, modelId, ['opt-log']]);
    store.saveStudyStep(answered, 'op-document-answer', undefined, binding);
  } finally {
    first.close();
  }
  const reopened = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    const store = new ChatSessionStore(reopened);
    expect(store.getStudyStep('step-document-restart')).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: derived,
      selection: ['opt-log'],
      tutorRequest: { document: choiceDocument },
    });
    expect(store.studyOperationBinding(session, 'op-document-answer')).toBe(
      JSON.stringify(['answer', 'step-document-restart', 1, derived, null, modelId, ['opt-log']]),
    );
    const tail = store.transcript(session, { direction: 'tail', limit: 1 });
    expect(tail.messages).toMatchObject([
      {
        role: 'study',
        step: {
          answer: derived,
          selection: ['opt-log'],
          tutorRequest: { document: choiceDocument },
        },
      },
    ]);
    const older = store.transcript(session, {
      direction: 'before',
      cursor: tail.messages[0]?.seq,
    });
    expect([...older.messages, ...tail.messages].map(({ seq }) => seq)).toEqual([1, 2, 3]);
    const claim: ChatTurn = {
      sessionId: session,
      turnId: 'turn-document-response',
      learnerMessageId: 'learner-document-response',
      assistantMessageId: 'assistant-document-response',
      modelId,
      create: false,
      tutor: {
        intent: 'response',
        stepId: 'step-document-restart',
        revision: 2,
        operationId: 'op-document-answer',
      },
    };
    store.claimTutorResponse(claim);

    const branch = store.fork({ sessionId: session, messageId: 'step-document-restart' });
    const branchCards = store
      .transcript(branch.id)
      .messages.filter((message) => message.role === 'study');
    expect(branchCards[0]?.role === 'study' ? branchCards[0].step : undefined).toMatchObject({
      readOnly: true,
      answer: derived,
      prompt: learningDocumentText(choiceDocument),
      tutorRequest: { modelId },
    });
    const frozen = branchCards[0];
    if (frozen?.role !== 'study') throw new Error('expected frozen study copy');
    expect(frozen.step).not.toHaveProperty('selection');
    expect(frozen.step.tutorRequest).not.toHaveProperty('document');
  } finally {
    reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('persists tutor request metadata, response claims and response markers across reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ophinion-chat-response-'));
  const path = join(directory, 'daemon.db');
  const modelId = 'local%2Fprovider/org/model';
  const session = 'response-restart';
  const first = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    const store = new ChatSessionStore(first);
    const step = studyStep('step-response-restart', session, {
      prompt: 'What runs after the current stack unwinds?',
      phase: 'awaiting_answer',
      tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId },
    });
    store.saveStudyStep(step, 'op-start', undefined, 'start');
    const answered: StudyStep = {
      ...step,
      phase: 'discussing',
      revision: 2,
      answer: 'Microtasks.',
    };
    const binding = JSON.stringify(['answer', step.id, 1, 'Microtasks.', null, modelId]);
    store.saveStudyStep(answered, 'op-answer', undefined, binding);
    const turn: ChatTurn = {
      sessionId: session,
      turnId: 'turn-response',
      learnerMessageId: 'learner-response',
      assistantMessageId: 'assistant-response',
      modelId,
      create: false,
      tutor: {
        intent: 'response',
        stepId: step.id,
        revision: 2,
        operationId: 'op-answer',
      },
    };
    store.claimTutorResponse(turn);
    store.commit({
      chat: turn,
      learnerText: TUTOR_RESPONSE_TEXT,
      assistantText: 'Feedback survives restart.',
      stopped: false,
    });
    expect(store.history(session)).toEqual([]);
  } finally {
    first.close();
  }
  const reopened = await openDaemonDatabase({ path, modules: [chatSessionsModule] });
  try {
    const store = new ChatSessionStore(reopened);
    expect(store.getStudyStep('step-response-restart')).toMatchObject({
      phase: 'discussing',
      revision: 2,
      answer: 'Microtasks.',
      tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId },
    });
    expect(store.studyOperationBinding(session, 'op-answer')).toBe(
      JSON.stringify(['answer', 'step-response-restart', 1, 'Microtasks.', null, modelId]),
    );
    const transcript = store.transcript(session);
    expect(transcript.messages.map(({ role, text }) => [role, text])).toEqual([
      ['study', 'Event loop steps'],
      ['learner', TUTOR_RESPONSE_TEXT],
      ['assistant', 'Feedback survives restart.'],
    ]);
    expect(transcript.messages[0]).toMatchObject({
      role: 'study',
      step: { tutorRequest: { messageId: 'assistant-1', callId: 'call-1', modelId } },
    });
    expect(store.history(session)).toEqual([]);
    expect(store.recentLearnerMessages(session)).toEqual([]);

    const branch = store.fork({ sessionId: session, messageId: 'assistant-response' });
    const branchTranscript = store.transcript(branch.id);
    expect(branchTranscript.messages.map(({ role, text }) => [role, text])).toEqual([
      ['study', 'Event loop steps'],
      ['learner', TUTOR_RESPONSE_TEXT],
      ['assistant', 'Feedback survives restart.'],
    ]);
    expect(branchTranscript.messages[0]).toMatchObject({
      role: 'study',
      step: { readOnly: true, tutorRequest: { modelId } },
    });
    expect(store.history(branch.id)).toEqual([]);
    expect(store.recentLearnerMessages(branch.id)).toEqual([]);

    const replay: ChatTurn = {
      sessionId: session,
      turnId: 'turn-response-replay',
      learnerMessageId: 'learner-response-replay',
      assistantMessageId: 'assistant-response-replay',
      modelId,
      create: false,
      tutor: {
        intent: 'response',
        stepId: 'step-response-restart',
        revision: 2,
        operationId: 'op-answer',
      },
    };
    expect(() => store.claimTutorResponse(replay)).toThrowError(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(
      reopened.read((sql) =>
        sql.get<{ count: number }>(
          'SELECT count(*) AS count FROM chat_tutor_response_claims WHERE session_id = ?',
          session,
        ),
      )?.count,
    ).toBe(1);
  } finally {
    reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});
