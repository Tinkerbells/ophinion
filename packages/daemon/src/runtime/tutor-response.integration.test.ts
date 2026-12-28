import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { WebSocket } from 'ws';
import {
  ChatTranscriptSnapshotSchema,
  StudyResultSchema,
  TUTOR_RESPONSE_TEXT,
  type ChatTranscriptSnapshot,
  type StudyStep,
  type TaskRecord,
  type TaskSubmitRequest,
  type TaskSubmitResponse,
} from '@ophinion/protocol/llm';
import { RUNTIME_PROTOCOL_VERSION, RUNTIME_WELCOME_TYPE } from '@ophinion/protocol/runtime';
import { createDaemonRuntime, type DaemonRuntime } from './composition.js';

const TOKEN = 'tutor-response-integration-token';
const configId = 'local-model';
const model = 'lesson/one';
const modelId = `${configId}/${model}`;
const access = { modelId, enabled: true };
const owner = { callerId: 'local', admin: true };
const SESSION_ID = 'tutor-response-session';
const MANUAL_SESSION_ID = 'manual-response-session';
const CONCEPT_ID = 'closures';
const SECOND_CONCEPT_ID = 'event-loop';
const QUESTION = 'Why does the returned function still see count after outer returns?';
const ANSWER = 'Because the closure keeps the lexical environment alive after outer returns.';
const EXPLANATION = 'A closure keeps access to variables from its defining lexical environment.';
const EXAMPLE = 'function outer() { let count = 0; return () => ++count; }';
const FEEDBACK = 'You named the lexical environment; now make its lifetime explicit.';
const RATIONALE = 'Identified the captured environment but not why it outlives the call.';

type Wire = Record<string, unknown>;

function isRecord(value: unknown): value is Wire {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function payloadOf(message: Wire): Wire {
  return isRecord(message.payload) ? message.payload : {};
}

function rawDataToText(data: Buffer | ArrayBuffer | Buffer[]): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function settings(runtime: DaemonRuntime, action: string, args: unknown, caller = owner) {
  return runtime.llm.settingsRouter.handle({ requestId: action, action, args }, caller);
}

function studyStepFrom(response: { error: unknown; result?: unknown }, context: string): StudyStep {
  expect(response.error, context).toBeNull();
  const result = StudyResultSchema.parse(response.result);
  expect(result.step, context).toBeDefined();
  return result.step as StudyStep;
}

async function startProvider(onPost: (body: Wire, response: ServerResponse) => void): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET') {
      response.end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!isRecord(parsed)) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: { message: 'expected object body' } }));
        return;
      }
      onPost(parsed, response);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function jsonResponse(response: ServerResponse, body: unknown): void {
  if (response.writableEnded) return;
  response.end(JSON.stringify(body));
}

const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };

function textResponse(content: string): unknown {
  return {
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
    usage,
  };
}

function toolResponse(
  content: string | null,
  toolCalls: readonly { id: string; name: string; args: Wire }[],
): unknown {
  return {
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content,
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
      },
    ],
    usage,
  };
}

function presentQuestionCall(): unknown {
  return toolResponse(EXPLANATION, [
    {
      id: 'call-present-1',
      name: 'core_learning_present',
      args: {
        mode: 'explain',
        text: EXPLANATION,
        example: EXAMPLE,
        question: QUESTION,
      },
    },
  ]);
}

function assessmentCall(step: StudyStep): unknown {
  return toolResponse(FEEDBACK, [
    {
      id: 'call-assess-1',
      name: 'core_learning_propose_assessment',
      args: {
        stepId: step.id,
        revision: step.revision,
        outcome: 'partial',
        rationale: RATIONALE,
        misconception: 'Treats the captured binding as a value copy.',
      },
    },
  ]);
}

function chatRequest(input: {
  sessionId: string;
  turnId: string;
  learnerMessageId: string;
  assistantMessageId: string;
  content: string;
  tutor: NonNullable<NonNullable<TaskSubmitRequest['chat']>['tutor']>;
  create: boolean;
  idempotencyKey: string;
  deadlineMs?: number;
}): TaskSubmitRequest {
  return {
    purpose: 'chat',
    messages: [{ role: 'user', content: input.content }],
    chat: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      learnerMessageId: input.learnerMessageId,
      assistantMessageId: input.assistantMessageId,
      modelId,
      create: input.create,
      tutor: input.tutor,
    },
    idempotencyKey: input.idempotencyKey,
    route: { configId, model },
    budget: { maxWallMs: 30_000 },
    deadlineAt: new Date(Date.now() + (input.deadlineMs ?? 60_000)).toISOString(),
  };
}

async function openRuntime(
  dataDir: string,
  baseUrl: string,
): Promise<{ runtime: DaemonRuntime; url: string }> {
  const runtime = await createDaemonRuntime({ dataDir, token: TOKEN });
  try {
    const address = await runtime.start();
    const result = await settings(runtime, 'setProviderConfig', {
      config: {
        id: configId,
        type: 'openai-compatible',
        label: 'Tutor response test',
        enabled: true,
        settings: { baseUrl, model, supportsStreaming: false },
        tools: { enabled: true, disabledTools: [] },
      },
    });
    expect(result.error).toBeNull();
    await settings(runtime, 'setGrant', {
      target: 'caller',
      callerId: 'local',
      grants: ['llm.generate'],
    });
    return { runtime, url: address.url };
  } catch (error) {
    await runtime.stop();
    throw error;
  }
}

async function waitForTask(
  runtime: DaemonRuntime,
  taskId: string,
  timeoutMs = 6_000,
): Promise<TaskRecord> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const record = await runtime.llm.gateway.getTask('local', taskId);
    if (
      record.status === 'succeeded' ||
      record.status === 'failed' ||
      record.status === 'cancelled'
    ) {
      return record;
    }
    if (performance.now() >= deadline) {
      throw new Error(`Timed out waiting for task ${taskId} (last status ${record.status})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function nextWire(
  ws: WebSocket,
  predicate: (message: Wire) => boolean,
  timeoutMs = 3_000,
): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('Timed out waiting for wire message'));
    }, timeoutMs);
    const onMessage = (data: Buffer | ArrayBuffer | Buffer[]): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToText(data));
      } catch {
        return;
      }
      if (!isRecord(parsed) || !predicate(parsed)) return;
      clearTimeout(timer);
      ws.off('message', onMessage);
      resolve(parsed);
    };
    ws.on('message', onMessage);
  });
}

async function connectWire(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  ws.on('error', () => undefined);
  await once(ws, 'open');
  const welcome = nextWire(ws, (message) => message.type === RUNTIME_WELCOME_TYPE);
  ws.send(
    JSON.stringify({
      type: 'runtime.hello',
      requestId: 'hello-1',
      clientId: 'tutor-response-test',
      token: TOKEN,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
    }),
  );
  expect(payloadOf(await welcome).protocolVersion).toBe(RUNTIME_PROTOCOL_VERSION);
  return ws;
}

let transactionId = 0;
async function seedConcept(ws: WebSocket, concept: Wire): Promise<void> {
  transactionId += 1;
  const requestId = `graph-${transactionId}`;
  const response = nextWire(
    ws,
    (message) =>
      message.type === 'learning.graph.transaction.response' &&
      isRecord(message.payload) &&
      message.payload.requestId === requestId,
  );
  ws.send(
    JSON.stringify({
      type: 'learning.graph.transaction.request',
      requestId,
      clientId: 'tutor-response-seed',
      transactionId,
      args: {},
      intent: { kind: 'upsertConcept', concept },
    }),
  );
  const payload = payloadOf(await response);
  expect(payload.error).toBeNull();
  expect(payload.status).toBe('accepted');
}

let transcriptCounter = 0;
async function readTranscript(ws: WebSocket, sessionId: string): Promise<ChatTranscriptSnapshot> {
  transcriptCounter += 1;
  const requestId = `transcript-${transcriptCounter}`;
  const response = nextWire(
    ws,
    (message) =>
      message.type === 'llm.chatTranscript.sync.response' &&
      isRecord(message.payload) &&
      message.payload.requestId === requestId,
  );
  ws.send(
    JSON.stringify({
      type: 'llm.chatTranscript.sync.request',
      requestId,
      args: { sessionId },
    }),
  );
  const payload = payloadOf(await response);
  expect(payload.error).toBeNull();
  return ChatTranscriptSnapshotSchema.parse(payload.snapshot);
}

async function presentTutorQuestion(
  runtime: DaemonRuntime,
  sessionId: string,
  idempotencyKey: string,
): Promise<StudyStep> {
  const started = await runtime.llm.gateway.submitTask(
    'local',
    chatRequest({
      sessionId,
      turnId: `turn-ask-${idempotencyKey}`,
      learnerMessageId: `learner-ask-${idempotencyKey}`,
      assistantMessageId: `assistant-ask-${idempotencyKey}`,
      content: 'Teach me closures and ask me a question.',
      tutor: { intent: 'conversation' },
      create: true,
      idempotencyKey,
    }),
  );
  const task = await waitForTask(runtime, started.taskId);
  expect(task.status).toBe('succeeded');
  const active = await settings(runtime, 'getActiveStudyStep', { sessionId });
  return studyStepFrom(active, 'active tutor question');
}

function emptyResponse(response: ServerResponse): void {
  response.statusCode = 500;
  response.end(JSON.stringify({ error: { message: 'unexpected provider call' } }));
}

test('tutor question submission with paid review survives restart, accepts one response and never leaks private answers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-tutor-response-'));
  const calls: Wire[] = [];
  let answerTarget: StudyStep | undefined;
  const provider = await startProvider((body, response) => {
    calls.push(body);
    if (calls.length === 1) {
      jsonResponse(response, presentQuestionCall());
      return;
    }
    if (calls.length === 2 && answerTarget !== undefined) {
      jsonResponse(response, assessmentCall(answerTarget));
      return;
    }
    if (calls.length === 3) {
      jsonResponse(response, textResponse('Review closures next: explain the lifetime.'));
      return;
    }
    emptyResponse(response);
  });
  let runtime: DaemonRuntime | undefined;
  let ws: WebSocket | undefined;
  try {
    const opened = await openRuntime(root, provider.baseUrl);
    runtime = opened.runtime;
    expect((await settings(runtime, 'setTutorAccess', access)).error).toBeNull();
    ws = await connectWire(opened.url);
    await seedConcept(ws, {
      id: CONCEPT_ID,
      title: 'Closures',
      description: 'A closure retains access to its defining lexical environment.',
      topic: 'javascript',
    });
    await seedConcept(ws, {
      id: SECOND_CONCEPT_ID,
      title: 'Event loop',
      description: 'The event loop schedules tasks and microtasks.',
      topic: 'javascript',
    });

    const questionStep = await presentTutorQuestion(runtime, SESSION_ID, 'ask-1');
    expect(questionStep).toMatchObject({
      sessionId: SESSION_ID,
      conceptId: CONCEPT_ID,
      title: 'Closures',
      topic: 'javascript',
      prompt: QUESTION,
      mode: 'recall',
      reason: 'new',
      phase: 'awaiting_answer',
      revision: 1,
      revealed: false,
      tutorRequest: {
        messageId: 'assistant-ask-ask-1',
        callId: 'call-present-1',
        modelId,
      },
    });
    expect(calls).toHaveLength(1);

    const firstTranscript = await readTranscript(ws, SESSION_ID);
    expect(firstTranscript.session.activeStepId).toBe(questionStep.id);
    const presentMessage = firstTranscript.messages.find(
      (message) => message.role === 'assistant' && message.id === 'assistant-ask-ask-1',
    );
    expect(presentMessage?.role === 'assistant' ? presentMessage.tutor : undefined).toMatchObject({
      kind: 'present',
      stepId: questionStep.id,
      revision: 1,
      mode: 'explain',
      text: EXPLANATION,
      example: EXAMPLE,
      question: QUESTION,
      assisted: false,
    });
    const card = firstTranscript.messages.find((message) => message.role === 'study');
    expect(card?.role === 'study' ? card.step : undefined).toMatchObject({
      id: questionStep.id,
      prompt: QUESTION,
      phase: 'awaiting_answer',
      tutorRequest: {
        messageId: 'assistant-ask-ask-1',
        callId: 'call-present-1',
        modelId,
      },
    });

    const mismatchedReview = await settings(runtime, 'studyAction', {
      sessionId: SESSION_ID,
      operationId: 'answer-mismatched-review',
      kind: 'answer',
      stepId: questionStep.id,
      revision: questionStep.revision,
      answer: ANSWER,
      reviewModelId: `${configId}/other-model`,
    });
    expect(mismatchedReview.error).toMatchObject({
      code: 'conflict',
      domainCode: 'learning.study_step_conflict',
    });
    expect(
      studyStepFrom(
        await settings(runtime, 'getActiveStudyStep', { sessionId: SESSION_ID }),
        'unchanged after mismatched review',
      ),
    ).toMatchObject({
      id: questionStep.id,
      phase: 'awaiting_answer',
      revision: questionStep.revision,
    });

    const answerOperationId = 'answer-operation-1';
    const answered = await settings(runtime, 'studyAction', {
      sessionId: SESSION_ID,
      operationId: answerOperationId,
      kind: 'answer',
      stepId: questionStep.id,
      revision: questionStep.revision,
      answer: ANSWER,
      reviewModelId: modelId,
    });
    const answeredStep = studyStepFrom(answered, 'durable paid answer');
    expect(answeredStep).toMatchObject({
      id: questionStep.id,
      phase: 'discussing',
      answer: ANSWER,
      revision: questionStep.revision + 1,
      tutorRequest: {
        messageId: 'assistant-ask-ask-1',
        callId: 'call-present-1',
        modelId,
      },
    });

    ws.close();
    ws = undefined;
    await runtime.stop();
    runtime = undefined;

    const reopened = await openRuntime(root, provider.baseUrl);
    runtime = reopened.runtime;
    expect(calls).toHaveLength(1);
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toMatchObject({
      available: true,
      enabled: true,
    });
    const restored = studyStepFrom(
      await settings(runtime, 'getActiveStudyStep', { sessionId: SESSION_ID }),
      'restored active step',
    );
    expect(restored).toMatchObject({
      id: answeredStep.id,
      phase: 'discussing',
      answer: ANSWER,
      revision: answeredStep.revision,
      tutorRequest: {
        messageId: 'assistant-ask-ask-1',
        callId: 'call-present-1',
        modelId,
      },
    });
    expect(calls).toHaveLength(1);

    ws = await connectWire(reopened.url);
    answerTarget = answeredStep;
    await expect(
      runtime.llm.gateway.submitTask(
        'local',
        chatRequest({
          sessionId: SESSION_ID,
          turnId: 'turn-forged-response',
          learnerMessageId: 'learner-forged-response',
          assistantMessageId: 'assistant-forged-response',
          content: TUTOR_RESPONSE_TEXT,
          tutor: {
            intent: 'response',
            stepId: answeredStep.id,
            revision: answeredStep.revision,
            operationId: 'forged-answer-operation',
          },
          create: false,
          idempotencyKey: 'forged-response-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toHaveLength(1);

    const responseRequest = chatRequest({
      sessionId: SESSION_ID,
      turnId: 'turn-response-1',
      learnerMessageId: 'learner-response-1',
      assistantMessageId: 'assistant-response-1',
      content: TUTOR_RESPONSE_TEXT,
      tutor: {
        intent: 'response',
        stepId: answeredStep.id,
        revision: answeredStep.revision,
        operationId: answerOperationId,
      },
      create: false,
      idempotencyKey: 'response-1',
    });
    const accepted = await runtime.llm.gateway.submitTask('local', responseRequest);
    const responseTask = await waitForTask(runtime, accepted.taskId);
    expect(responseTask.status).toBe('succeeded');
    expect(responseTask.result?.text).toBe(FEEDBACK);
    expect(calls).toHaveLength(2);

    const responseBody = calls[1] as Wire;
    const responseMessages = Array.isArray(responseBody.messages)
      ? responseBody.messages.filter(isRecord)
      : [];
    expect(
      responseMessages.some(
        (message) => message.role === 'user' && message.content === TUTOR_RESPONSE_TEXT,
      ),
    ).toBe(true);
    expect(
      responseMessages.some(
        (message) => message.role === 'user' && String(message.content).includes(ANSWER),
      ),
    ).toBe(false);
    expect(JSON.stringify(responseBody)).toContain(ANSWER);

    const afterResponse = await readTranscript(ws, SESSION_ID);
    const feedback = afterResponse.messages.find(
      (message) => message.role === 'assistant' && message.id === 'assistant-response-1',
    );
    expect(feedback?.role === 'assistant' ? feedback.text : undefined).toBe(FEEDBACK);
    expect(feedback?.role === 'assistant' ? feedback.tutor : undefined).toMatchObject({
      kind: 'assessment',
      stepId: answeredStep.id,
      revision: answeredStep.revision,
      outcome: 'partial',
      rationale: RATIONALE,
      misconception: 'Treats the captured binding as a value copy.',
      assisted: false,
    });
    const learnerTexts = afterResponse.messages
      .filter((message) => message.role === 'learner')
      .map((message) => message.text);
    expect(learnerTexts).toContain(TUTOR_RESPONSE_TEXT);
    expect(learnerTexts.some((text) => text.includes(ANSWER))).toBe(false);
    const activeAfterResponse = studyStepFrom(
      await settings(runtime, 'getActiveStudyStep', { sessionId: SESSION_ID }),
      'active after assessment proposal',
    );
    expect(activeAfterResponse).toMatchObject({
      id: answeredStep.id,
      phase: 'discussing',
      revision: answeredStep.revision,
    });

    const replayed: TaskSubmitResponse = await runtime.llm.gateway.submitTask(
      'local',
      responseRequest,
    );
    expect(replayed).toMatchObject({ taskId: accepted.taskId, deduplicated: true });
    expect(calls).toHaveLength(2);

    const conflicting = chatRequest({
      sessionId: SESSION_ID,
      turnId: 'turn-response-2',
      learnerMessageId: 'learner-response-2',
      assistantMessageId: 'assistant-response-2',
      content: TUTOR_RESPONSE_TEXT,
      tutor: {
        intent: 'response',
        stepId: answeredStep.id,
        revision: answeredStep.revision,
        operationId: answerOperationId,
      },
      create: false,
      idempotencyKey: 'response-2',
    });
    await expect(runtime.llm.gateway.submitTask('local', conflicting)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(calls).toHaveLength(2);

    const ordinary = await runtime.llm.gateway.submitTask(
      'local',
      chatRequest({
        sessionId: SESSION_ID,
        turnId: 'turn-conversation-2',
        learnerMessageId: 'learner-conversation-2',
        assistantMessageId: 'assistant-conversation-2',
        content: 'What should I review next?',
        tutor: { intent: 'conversation' },
        create: false,
        idempotencyKey: 'conversation-2',
      }),
    );
    const ordinaryTask = await waitForTask(runtime, ordinary.taskId);
    expect(ordinaryTask.status).toBe('succeeded');
    expect(calls).toHaveLength(3);
    const ordinaryBody = JSON.stringify(calls[2]);
    expect(ordinaryBody).not.toContain(ANSWER);
    expect(ordinaryBody).not.toContain(TUTOR_RESPONSE_TEXT);
    expect(ordinaryBody).not.toContain(FEEDBACK);

    const manualStarted = await settings(runtime, 'studyAction', {
      sessionId: MANUAL_SESSION_ID,
      operationId: 'manual-start-1',
      kind: 'start',
      action: 'learn',
      conceptId: SECOND_CONCEPT_ID,
    });
    const manualStep = studyStepFrom(manualStarted, 'manual start');
    const began = studyStepFrom(
      await settings(runtime, 'studyAction', {
        sessionId: MANUAL_SESSION_ID,
        operationId: 'manual-begin-1',
        kind: 'begin',
        stepId: manualStep.id,
        revision: manualStep.revision,
      }),
      'manual begin',
    );
    const manualAnswerOperationId = 'manual-answer-1';
    const manualAnswered = studyStepFrom(
      await settings(runtime, 'studyAction', {
        sessionId: MANUAL_SESSION_ID,
        operationId: manualAnswerOperationId,
        kind: 'answer',
        stepId: began.id,
        revision: began.revision,
        answer: 'Timers run in the macrotask queue after microtasks.',
      }),
      'manual answer without review',
    );
    await expect(
      runtime.llm.gateway.submitTask(
        'local',
        chatRequest({
          sessionId: MANUAL_SESSION_ID,
          turnId: 'turn-manual-review',
          learnerMessageId: 'learner-manual-review',
          assistantMessageId: 'assistant-manual-review',
          content: TUTOR_RESPONSE_TEXT,
          tutor: {
            intent: 'response',
            stepId: manualAnswered.id,
            revision: manualAnswered.revision,
            operationId: manualAnswerOperationId,
          },
          create: false,
          idempotencyKey: 'manual-review-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toHaveLength(3);
  } finally {
    ws?.close();
    await runtime?.stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test('revoking and re-enabling tutor consent still refuses the saved answer operation without a paid call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-tutor-response-revoke-'));
  const calls: Wire[] = [];
  const provider = await startProvider((body, response) => {
    calls.push(body);
    if (calls.length === 1) {
      jsonResponse(response, presentQuestionCall());
      return;
    }
    emptyResponse(response);
  });
  let runtime: DaemonRuntime | undefined;
  let ws: WebSocket | undefined;
  try {
    const opened = await openRuntime(root, provider.baseUrl);
    runtime = opened.runtime;
    expect((await settings(runtime, 'setTutorAccess', access)).error).toBeNull();
    ws = await connectWire(opened.url);
    await seedConcept(ws, {
      id: CONCEPT_ID,
      title: 'Closures',
      description: 'A closure retains access to its defining lexical environment.',
      topic: 'javascript',
    });

    const questionStep = await presentTutorQuestion(runtime, SESSION_ID, 'revoke-ask');
    const answerOperationId = 'revoke-answer-1';
    const answeredStep = studyStepFrom(
      await settings(runtime, 'studyAction', {
        sessionId: SESSION_ID,
        operationId: answerOperationId,
        kind: 'answer',
        stepId: questionStep.id,
        revision: questionStep.revision,
        answer: ANSWER,
        reviewModelId: modelId,
      }),
      'answer before revoke',
    );
    expect(
      (await settings(runtime, 'setTutorAccess', { modelId, enabled: false })).error,
    ).toBeNull();
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toMatchObject({
      available: true,
      enabled: false,
    });
    expect((await settings(runtime, 'setTutorAccess', access)).error).toBeNull();
    expect((await settings(runtime, 'getTutorAccess', { modelId })).result).toMatchObject({
      available: true,
      enabled: true,
    });

    await expect(
      runtime.llm.gateway.submitTask(
        'local',
        chatRequest({
          sessionId: SESSION_ID,
          turnId: 'turn-revoked-response',
          learnerMessageId: 'learner-revoked-response',
          assistantMessageId: 'assistant-revoked-response',
          content: TUTOR_RESPONSE_TEXT,
          tutor: {
            intent: 'response',
            stepId: answeredStep.id,
            revision: answeredStep.revision,
            operationId: answerOperationId,
          },
          create: false,
          idempotencyKey: 'revoked-response-1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(calls).toHaveLength(1);
    expect(runtime.llm.taskStore.list()).toHaveLength(1);
  } finally {
    ws?.close();
    await runtime?.stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test('timed out paid review fails once without automatic paid replay after restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ophinion-tutor-response-timeout-'));
  const calls: Wire[] = [];
  const startedReview = new EventEmitter();
  const reviewRequested = once(startedReview, 'requested', { signal: AbortSignal.timeout(5_000) });
  const provider = await startProvider((body, response) => {
    calls.push(body);
    if (calls.length === 1) {
      jsonResponse(response, presentQuestionCall());
      return;
    }
    if (calls.length === 2) {
      startedReview.emit('requested');
      // Deliberately withhold the response so the response task exceeds its deadline.
      return;
    }
    emptyResponse(response);
  });
  let runtime: DaemonRuntime | undefined;
  let ws: WebSocket | undefined;
  try {
    const opened = await openRuntime(root, provider.baseUrl);
    runtime = opened.runtime;
    expect((await settings(runtime, 'setTutorAccess', access)).error).toBeNull();
    ws = await connectWire(opened.url);
    await seedConcept(ws, {
      id: CONCEPT_ID,
      title: 'Closures',
      description: 'A closure retains access to its defining lexical environment.',
      topic: 'javascript',
    });

    const questionStep = await presentTutorQuestion(runtime, SESSION_ID, 'timeout-ask');
    const answerOperationId = 'timeout-answer-1';
    const answeredStep = studyStepFrom(
      await settings(runtime, 'studyAction', {
        sessionId: SESSION_ID,
        operationId: answerOperationId,
        kind: 'answer',
        stepId: questionStep.id,
        revision: questionStep.revision,
        answer: ANSWER,
        reviewModelId: modelId,
      }),
      'answered step before timeout',
    );

    // The daemon's wall-clock deadline aborts the provider fetch; this integration case needs
    // the real clock rather than fake timers.
    const accepted = await runtime.llm.gateway.submitTask(
      'local',
      chatRequest({
        sessionId: SESSION_ID,
        turnId: 'turn-timeout-response',
        learnerMessageId: 'learner-timeout-response',
        assistantMessageId: 'assistant-timeout-response',
        content: TUTOR_RESPONSE_TEXT,
        tutor: {
          intent: 'response',
          stepId: answeredStep.id,
          revision: answeredStep.revision,
          operationId: answerOperationId,
        },
        create: false,
        idempotencyKey: 'timeout-response',
        deadlineMs: 1_500,
      }),
    );
    await reviewRequested;
    const competing = {
      sessionId: SESSION_ID,
      stepId: answeredStep.id,
      revision: answeredStep.revision,
    };
    for (const action of [
      { kind: 'answer', answer: 'A new explanation.' },
      { kind: 'skip' },
      { kind: 'confirm', outcome: 'correct' },
    ]) {
      const result = await settings(runtime, 'studyAction', {
        ...competing,
        ...action,
        operationId: `during-review-${action.kind}`,
      });
      expect(result.error).toMatchObject({ code: 'conflict' });
    }
    const failed = await waitForTask(runtime, accepted.taskId, 7_000);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'llm_timeout', retryable: false });
    expect(calls).toHaveLength(2);
    const responseBody = JSON.stringify(calls[1]);
    expect(responseBody).toContain(ANSWER);
    expect(responseBody).toContain(TUTOR_RESPONSE_TEXT);

    expect(
      studyStepFrom(
        await settings(runtime, 'getActiveStudyStep', { sessionId: SESSION_ID }),
        'after timeout',
      ),
    ).toEqual(answeredStep);

    ws.close();
    ws = undefined;
    await runtime.stop();
    runtime = undefined;
    const reopened = await openRuntime(root, provider.baseUrl);
    runtime = reopened.runtime;
    const recovered = await runtime.llm.gateway.getTask('local', accepted.taskId);
    expect(recovered.status).toBe('failed');
    expect(recovered.error).toMatchObject({ code: 'llm_timeout', retryable: false });
    expect(calls).toHaveLength(2);
  } finally {
    ws?.close();
    await runtime?.stop();
    await provider.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
