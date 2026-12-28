// Shared production-browser fixture for the chat-first learning acceptance suite.
// Starts a real loopback daemon on a temporary store; no production fault hooks.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test as base, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { RUNTIME_PROTOCOL_VERSION } from '../packages/protocol/src/runtime/descriptor';

export { RUNTIME_PROTOCOL_VERSION };

const DAEMON_MAIN = resolve(process.cwd(), 'packages/daemon/dist/runtime/main.js');
const LISTENING = /listening on ws:\/\/127\.0\.0\.1:(\d+)/;

export interface JournalRecord {
  readonly seq?: number;
  readonly outcome?: string;
  readonly events?: readonly { readonly type?: string; readonly payload?: unknown }[];
  readonly receipt?: unknown;
}

export interface JournalAttempt {
  readonly attemptId: string;
  readonly conceptId: string;
  readonly mode: string;
  readonly outcome: string;
  readonly selfExplanation?: string;
  readonly sessionId?: string;
  readonly stepId?: string;
  readonly stepRevision?: number;
}

export interface DaemonHandle {
  readonly endpoint: string;
  readonly port: number;
  readonly token: string;
  readonly dataDir: string;
  stop(): Promise<void>;
  restart(): Promise<void>;
  dispose(): Promise<void>;
}

export interface DaemonStartOptions {
  readonly env?: Readonly<Record<string, string>>;
}

function spawnDaemon(
  dataDir: string,
  token: string,
  port: number,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<{ child: ChildProcess; port: number }> {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [DAEMON_MAIN], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...extraEnv,
        OPHINION_DATA_DIR: dataDir,
        OPHINION_DAEMON_HOST: '127.0.0.1',
        OPHINION_DAEMON_PORT: String(port),
        OPHINION_DAEMON_TOKEN: token,
        EXPO_NO_TELEMETRY: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const finish = (error?: Error, startedPort?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('exit', onExit);
      child.off('error', finish);
      if (error) rejectStart(error);
      else resolveStart({ child, port: startedPort ?? 0 });
    };
    const onData = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      const match = LISTENING.exec(output);
      if (match) finish(undefined, Number(match[1]));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      finish(
        new Error(
          `daemon exited before listening (code=${String(code)}, signal=${String(signal)}): ${output}`,
        ),
      );
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`daemon did not start in time: ${output}`));
    }, 15_000);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', onExit);
    child.once('error', finish);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill('SIGTERM');
  });
}

export async function startIsolatedDaemon(options: DaemonStartOptions = {}): Promise<DaemonHandle> {
  const dataDir = await mkdtemp(join(tmpdir(), 'ophinion-practice-'));
  const token = randomBytes(24).toString('base64url');
  const extraEnv = options.env ?? {};
  let child: ChildProcess;
  let port: number;
  try {
    const started = await spawnDaemon(dataDir, token, 0, extraEnv);
    child = started.child;
    port = started.port;
  } catch (error) {
    await rm(dataDir, { recursive: true, force: true });
    throw error;
  }
  const stop = async () => {
    await stopChild(child);
  };
  const restart = async () => {
    await stop();
    child = (await spawnDaemon(dataDir, token, port, extraEnv)).child;
  };
  return {
    endpoint: `ws://127.0.0.1:${port}`,
    get port() {
      return port;
    },
    token,
    dataDir,
    stop,
    restart,
    dispose: async () => {
      await stop();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export async function readJournal(dataDir: string): Promise<JournalRecord[]> {
  let content: string;
  try {
    content = await readFile(join(dataDir, 'learning', 'journal.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  // Only newline-terminated journal records are committed.
  return content
    .slice(0, content.lastIndexOf('\n') + 1)
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as JournalRecord);
}

export async function readDaemonLog(dataDir: string): Promise<string> {
  try {
    return await readFile(join(dataDir, 'runtime', 'daemon.log'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function conceptIdFromPayload(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || !('concept' in payload)) return null;
  const concept = payload.concept;
  if (typeof concept !== 'object' || concept === null || !('id' in concept)) return null;
  return typeof concept.id === 'string' ? concept.id : null;
}

export async function readConceptIds(dataDir: string): Promise<string[]> {
  const records = await readJournal(dataDir);
  const ids: string[] = [];
  for (const record of records) {
    if (record.outcome !== 'accepted' || !Array.isArray(record.events)) continue;
    for (const event of record.events) {
      if (event.type !== 'concept.upserted') continue;
      const id = conceptIdFromPayload(event.payload);
      if (id !== null) ids.push(id);
    }
  }
  return ids;
}

export async function readAttempts(dataDir: string): Promise<JournalAttempt[]> {
  const records = await readJournal(dataDir);
  const attempts: JournalAttempt[] = [];
  for (const record of records) {
    if (record.outcome !== 'accepted' || !Array.isArray(record.events)) continue;
    for (const event of record.events) {
      if (event.type !== 'attempt.recorded' || typeof event.payload !== 'object') continue;
      attempts.push(event.payload as JournalAttempt);
    }
  }
  return attempts;
}

/** Removes a concept through a second real daemon connection, as a concurrent client would. */
export async function removeConceptFromDaemon(
  endpoint: string,
  token: string,
  conceptId: string,
): Promise<void> {
  const url = endpoint.endsWith('/') ? endpoint : `${endpoint}/`;
  const socket = new globalThis.WebSocket(url);
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  const timer = setTimeout(() => finish(new Error('helper remove timed out')), 10_000);
  const finish = (error?: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try {
      socket.close();
    } catch {
      // Socket already closing.
    }
    if (error) reject(error);
    else resolve();
  };
  socket.addEventListener('error', () => finish(new Error('helper websocket error')));
  socket.addEventListener('open', () => {
    socket.send(
      JSON.stringify({
        type: 'runtime.hello',
        requestId: 'helper-hello',
        clientId: 'practice-browser-helper',
        token,
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
      }),
    );
  });
  socket.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') return;
    const frame = parseFrame(event.data);
    if (frame?.type === 'runtime.error') {
      finish(new Error('helper handshake was refused'));
      return;
    }
    if (frame?.type === 'runtime.welcome') {
      socket.send(
        JSON.stringify({
          type: 'learning.graph.transaction.request',
          requestId: 'helper-remove-1',
          clientId: 'practice-browser-helper',
          transactionId: 1,
          args: {},
          intent: { kind: 'removeConcept', conceptId },
        }),
      );
      return;
    }
    if (
      frame?.type === 'learning.graph.transaction.response' &&
      frame.payload?.requestId === 'helper-remove-1'
    ) {
      if (frame.payload.status === 'accepted') finish();
      else finish(new Error('helper concept removal was refused'));
    }
  });
  await promise;
}

export interface WireFrame {
  readonly type?: string;
  readonly payload?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export type StudyActionKind = 'start' | 'answer' | 'reveal' | 'skip' | 'confirm' | 'begin';

export interface StudyRequestSummary {
  readonly requestId: string;
  readonly action: 'studyAction' | 'getActiveStudyStep';
  readonly kind?: StudyActionKind;
  readonly startAction?: string;
  readonly sessionId?: string;
  readonly operationId?: string;
  readonly stepId?: string;
  readonly revision?: number;
  readonly outcome?: string;
  readonly answer?: string;
  readonly conceptId?: string;
  readonly modelId?: string;
  readonly reviewModelId?: string;
}

export interface ConceptRequestSummary {
  readonly requestId: string;
  readonly transactionId: number;
  readonly conceptId: string;
}

export interface PracticeWire {
  readonly studyRequests: StudyRequestSummary[];
  readonly conceptRequests: ConceptRequestSummary[];
  readonly studyResponses: WireFrame[];
  readonly sentAmbiguousResponses: WireFrame[];
  readonly liveUpdates: string[];
  readonly failedReadRequests: string[];
  readonly connections: number[];
  droppedStudyRequest: StudyRequestSummary | null;
  heldAt: Promise<void>;
  conceptHeldAt: Promise<void>;
  armResponseHold(kind?: StudyActionKind): void;
  armDropStudyRequest(kind?: StudyActionKind): void;
  armConceptHold(): void;
  armUncertainConceptResponse(): void;
  armReadFailure(count?: number): void;
  suppressLiveUpdates(enabled: boolean): void;
  waitForStudyAction(kind: StudyActionKind, count?: number): Promise<void>;
  waitForConceptRequest(count?: number): Promise<void>;
  waitForConnections(count: number): Promise<void>;
  waitForHold(): Promise<void>;
  waitForConceptHold(): Promise<void>;
  waitForLiveUpdate(type?: string): Promise<void>;
  waitForFailedReads(count: number): Promise<void>;
  dropHeldResponseAndClose(): void;
  releaseHeldResponse(): void;
  releaseHeldConceptResponse(): void;
}

export function parseFrame(message: string | Buffer): WireFrame | null {
  try {
    const parsed = JSON.parse(message.toString()) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as WireFrame) : null;
  } catch {
    return null;
  }
}

interface WireState {
  studyRequests: StudyRequestSummary[];
  conceptRequests: ConceptRequestSummary[];
  studyRequestIds: Set<string>;
  studyResponses: WireFrame[];
  sentAmbiguousResponses: WireFrame[];
  liveUpdates: string[];
  failedReadRequests: string[];
  graphRequestIds: Set<string>;
  holdKind: StudyActionKind | null;
  heldRequestId: string | null;
  heldRelease: (() => void) | null;
  heldDrop: (() => void) | null;
  dropKind: StudyActionKind | null;
  droppedStudyRequest: StudyRequestSummary | null;
  conceptHoldArmed: boolean;
  conceptHoldRequestId: string | null;
  heldConceptRelease: (() => void) | null;
  uncertainConceptArmed: boolean;
  failReadsRemaining: number;
  suppressUpdates: boolean;
  resolveHold: () => void;
  resolveConceptHold: () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function conceptIdOf(concept: unknown): string {
  if (typeof concept !== 'object' || concept === null || !('id' in concept)) return '';
  return typeof concept.id === 'string' ? concept.id : '';
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function ambiguousTransactionFrame(
  type: string,
  requestId: string,
  transactionId: unknown,
): WireFrame {
  return {
    type,
    payload: {
      requestId,
      transactionId,
      status: 'rejected',
      syncId: null,
      error: {
        code: 'conflict',
        message: 'Transaction expired',
        retryable: false,
        domainCode: 'sync.transaction_expired',
      },
    },
  };
}

function sendAmbiguous(
  state: WireState,
  ws: WebSocketRoute,
  type: string,
  requestId: string,
  transactionId: unknown,
): void {
  const ambiguous = ambiguousTransactionFrame(type, requestId, transactionId);
  state.sentAmbiguousResponses.push(ambiguous);
  ws.send(JSON.stringify(ambiguous));
}

function summarizeStudyRequest(frame: WireFrame): StudyRequestSummary | null {
  const payload = asRecord(frame.payload ?? frame);
  if (!payload) return null;
  const envelopeAction = optionalString(payload.action);
  if (envelopeAction !== 'studyAction' && envelopeAction !== 'getActiveStudyStep') return null;
  const args = asRecord(payload.args) ?? {};
  const rawKind = optionalString(args.kind);
  const kind =
    rawKind === 'start' ||
    rawKind === 'answer' ||
    rawKind === 'reveal' ||
    rawKind === 'skip' ||
    rawKind === 'confirm' ||
    rawKind === 'begin'
      ? rawKind
      : undefined;
  return {
    requestId: String(payload.requestId ?? ''),
    action: envelopeAction,
    ...(kind !== undefined ? { kind } : {}),
    ...(optionalString(args.action) !== undefined
      ? { startAction: optionalString(args.action) }
      : {}),
    ...(optionalString(args.sessionId) !== undefined
      ? { sessionId: optionalString(args.sessionId) }
      : {}),
    ...(optionalString(args.operationId) !== undefined
      ? { operationId: optionalString(args.operationId) }
      : {}),
    ...(optionalString(args.stepId) !== undefined ? { stepId: optionalString(args.stepId) } : {}),
    ...(optionalNumber(args.revision) !== undefined
      ? { revision: optionalNumber(args.revision) }
      : {}),
    ...(optionalString(args.outcome) !== undefined
      ? { outcome: optionalString(args.outcome) }
      : {}),
    ...(optionalString(args.answer) !== undefined ? { answer: optionalString(args.answer) } : {}),
    ...(optionalString(args.conceptId) !== undefined
      ? { conceptId: optionalString(args.conceptId) }
      : {}),
    ...(optionalString(args.modelId) !== undefined
      ? { modelId: optionalString(args.modelId) }
      : {}),
    ...(optionalString(args.reviewModelId) !== undefined
      ? { reviewModelId: optionalString(args.reviewModelId) }
      : {}),
  };
}

function handleConceptRequest(state: WireState, ws: WebSocketRoute, frame: WireFrame): boolean {
  const payload = asRecord(frame.payload ?? frame);
  if (!payload) return false;
  const requestId = String(payload.requestId ?? '');
  const transactionId = Number(payload.transactionId ?? 0);
  state.graphRequestIds.add(requestId);
  const intent = asRecord(payload.intent);
  if (!intent || intent.kind !== 'upsertConcept') return false;
  state.conceptRequests.push({
    requestId,
    transactionId,
    conceptId: conceptIdOf(intent.concept),
  });
  if (state.conceptHoldArmed && state.conceptHoldRequestId === null) {
    state.conceptHoldRequestId = requestId;
  }
  if (!state.uncertainConceptArmed) return false;
  state.uncertainConceptArmed = false;
  sendAmbiguous(state, ws, 'learning.graph.transaction.response', requestId, transactionId);
  return true;
}

function handleStudyRequest(
  state: WireState,
  ws: WebSocketRoute,
  server: WebSocketRoute,
  frame: WireFrame,
  message: string | Buffer,
): boolean {
  const summary = summarizeStudyRequest(frame);
  if (!summary) return false;
  state.studyRequestIds.add(summary.requestId);
  state.studyRequests.push(summary);
  if (summary.action === 'studyAction' && summary.kind === state.dropKind) {
    state.dropKind = null;
    state.droppedStudyRequest = summary;
    // Drop the request before the daemon sees it and tear the page socket down: the outcome is
    // unresolved on both sides until the client reconciles.
    void ws.close({ code: 1011, reason: 'request lost before acknowledgement' });
    return true;
  }
  if (
    summary.action === 'studyAction' &&
    summary.kind === state.holdKind &&
    state.heldRequestId === null
  ) {
    state.heldRequestId = summary.requestId;
  }
  server.send(message);
  return true;
}

function isSyncReadRequest(type: string | undefined): type is string {
  return type === 'learning.graph.sync.request' || type === 'learning.plan.sync.request';
}

function failRead(state: WireState, ws: WebSocketRoute, frame: WireFrame, type: string): void {
  state.failReadsRemaining -= 1;
  state.failedReadRequests.push(type);
  const requestId = typeof frame.requestId === 'string' ? frame.requestId : '';
  ws.send(
    JSON.stringify({
      type: type.replace(/\.request$/, '.response'),
      payload: {
        requestId,
        error: { code: 'internal', message: 'Daemon read unavailable', retryable: false },
      },
    }),
  );
}

function handlePageMessage(
  state: WireState,
  ws: WebSocketRoute,
  server: WebSocketRoute,
  message: string | Buffer,
): void {
  const frame = parseFrame(message);
  if (!frame) {
    server.send(message);
    return;
  }
  const envelope = asRecord(frame.payload ?? frame);
  const envelopeAction = envelope ? optionalString(envelope.action) : undefined;
  if (envelopeAction === 'studyAction' || envelopeAction === 'getActiveStudyStep') {
    if (handleStudyRequest(state, ws, server, frame, message)) return;
  }
  if (frame.type === 'learning.graph.transaction.request') {
    if (!handleConceptRequest(state, ws, frame)) server.send(message);
    return;
  }
  if (isSyncReadRequest(frame.type) && state.failReadsRemaining > 0) {
    failRead(state, ws, frame, frame.type);
    return;
  }
  server.send(message);
}

function isLiveUpdate(type: string | undefined): type is string {
  return typeof type === 'string' && type.endsWith('.update');
}

function handleStudyResponse(
  state: WireState,
  ws: WebSocketRoute,
  message: string | Buffer,
  frame: WireFrame,
): boolean {
  const payload = asRecord(frame.payload ?? frame);
  if (!payload) return false;
  const requestId = String(payload.requestId ?? '');
  if (!state.studyRequestIds.has(requestId)) return false;
  state.studyResponses.push(frame);
  if (state.heldRequestId !== requestId) return false;
  state.heldRequestId = null;
  state.holdKind = null;
  state.heldRelease = () => ws.send(message);
  state.heldDrop = () => {
    void ws.close({ code: 1011, reason: 'acknowledgement lost' });
  };
  state.resolveHold();
  return true;
}

function handleConceptResponse(
  state: WireState,
  ws: WebSocketRoute,
  message: string | Buffer,
  frame: WireFrame,
): boolean {
  const payload = asRecord(frame.payload ?? frame);
  if (!payload) return false;
  const requestId = String(payload.requestId ?? '');
  if (!state.graphRequestIds.has(requestId) || state.conceptHoldRequestId !== requestId) {
    return false;
  }
  state.conceptHoldRequestId = null;
  state.conceptHoldArmed = false;
  state.heldConceptRelease = () => ws.send(message);
  state.resolveConceptHold();
  return true;
}

function handleServerMessage(state: WireState, ws: WebSocketRoute, message: string | Buffer): void {
  const frame = parseFrame(message);
  if (!frame) {
    ws.send(message);
    return;
  }
  if (isLiveUpdate(frame.type)) {
    state.liveUpdates.push(frame.type);
    if (!state.suppressUpdates) ws.send(message);
    return;
  }
  if (frame.type === 'llm.settings.response' && handleStudyResponse(state, ws, message, frame)) {
    return;
  }
  if (
    frame.type === 'learning.graph.transaction.response' &&
    handleConceptResponse(state, ws, message, frame)
  ) {
    return;
  }
  ws.send(message);
}

/** Routes the app's loopback WebSocket through the real daemon and injects bounded wire faults. */
export async function routePracticeWire(page: Page): Promise<PracticeWire> {
  const connections: number[] = [];
  const { promise: heldAt, resolve: resolveHold } = Promise.withResolvers<void>();
  const { promise: conceptHeldAt, resolve: resolveConceptHold } = Promise.withResolvers<void>();
  const state: WireState = {
    studyRequests: [],
    conceptRequests: [],
    studyRequestIds: new Set<string>(),
    studyResponses: [],
    sentAmbiguousResponses: [],
    liveUpdates: [],
    failedReadRequests: [],
    graphRequestIds: new Set<string>(),
    holdKind: null,
    heldRequestId: null,
    heldRelease: null,
    heldDrop: null,
    dropKind: null,
    droppedStudyRequest: null,
    conceptHoldArmed: false,
    conceptHoldRequestId: null,
    heldConceptRelease: null,
    uncertainConceptArmed: false,
    failReadsRemaining: 0,
    suppressUpdates: false,
    resolveHold,
    resolveConceptHold,
  };

  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:\d+\/?$/, (ws) => {
    const server = ws.connectToServer();
    connections.push(1);
    ws.onMessage((message) => handlePageMessage(state, ws, server, message));
    server.onMessage((message) => handleServerMessage(state, ws, message));
  });

  return {
    studyRequests: state.studyRequests,
    conceptRequests: state.conceptRequests,
    studyResponses: state.studyResponses,
    sentAmbiguousResponses: state.sentAmbiguousResponses,
    liveUpdates: state.liveUpdates,
    failedReadRequests: state.failedReadRequests,
    connections,
    get droppedStudyRequest() {
      return state.droppedStudyRequest;
    },
    set droppedStudyRequest(value: StudyRequestSummary | null) {
      state.droppedStudyRequest = value;
    },
    heldAt,
    conceptHeldAt,
    armResponseHold: (kind = 'confirm') => {
      state.holdKind = kind;
      state.heldRequestId = null;
    },
    armDropStudyRequest: (kind = 'confirm') => {
      state.dropKind = kind;
    },
    armConceptHold: () => {
      state.conceptHoldArmed = true;
    },
    armUncertainConceptResponse: () => {
      state.uncertainConceptArmed = true;
    },
    armReadFailure: (count = 2) => {
      state.failReadsRemaining = count;
    },
    suppressLiveUpdates: (enabled) => {
      state.suppressUpdates = enabled;
    },
    waitForStudyAction: async (kind, count = 1) => {
      await expect
        .poll(
          () =>
            state.studyRequests.filter(
              (entry) => entry.action === 'studyAction' && entry.kind === kind,
            ).length,
          { timeout: 15_000 },
        )
        .toBeGreaterThanOrEqual(count);
    },
    waitForConceptRequest: async (count = 1) => {
      await expect
        .poll(() => state.conceptRequests.length, { timeout: 15_000 })
        .toBeGreaterThanOrEqual(count);
    },
    waitForConnections: async (count) => {
      await expect
        .poll(() => connections.length, { timeout: 20_000 })
        .toBeGreaterThanOrEqual(count);
    },
    waitForHold: async () => {
      await heldAt;
    },
    waitForConceptHold: async () => {
      await conceptHeldAt;
    },
    waitForLiveUpdate: async (type) => {
      await expect
        .poll(
          () =>
            type
              ? state.liveUpdates.filter((entry) => entry === type).length
              : state.liveUpdates.length,
          { timeout: 15_000 },
        )
        .toBeGreaterThan(0);
    },
    waitForFailedReads: async (count) => {
      await expect
        .poll(() => state.failedReadRequests.length, { timeout: 15_000 })
        .toBeGreaterThanOrEqual(count);
    },
    dropHeldResponseAndClose: () => {
      const drop = state.heldDrop;
      state.heldDrop = null;
      state.heldRelease = null;
      drop?.();
    },
    releaseHeldResponse: () => {
      const release = state.heldRelease;
      state.heldRelease = null;
      state.heldDrop = null;
      release?.();
    },
    releaseHeldConceptResponse: () => {
      const release = state.heldConceptRelease;
      state.heldConceptRelease = null;
      release?.();
    },
  };
}

export interface NetworkObservation {
  readonly serviceRequests: string[];
  readonly sockets: string[];
  readonly pageErrors: string[];
  readonly consoleMessages: string[];
  expectNoExternal(httpOrigins: readonly string[], daemonEndpoint: string): void;
  expectSilent(): void;
  expectNoCredentialLeak(token: string): Promise<void>;
}

/** Records network origins, WebSocket URLs, console output and page errors for one page. */
export function observeNetwork(page: Page): NetworkObservation {
  const allRequests: string[] = [];
  const serviceRequests: string[] = [];
  const sockets: string[] = [];
  const pageErrors: string[] = [];
  const consoleMessages: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('ws')) {
      allRequests.push(url);
    }
    if (['fetch', 'xhr', 'eventsource', 'websocket'].includes(request.resourceType())) {
      serviceRequests.push(url);
    }
  });
  page.on('websocket', (socket) => sockets.push(socket.url()));
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => consoleMessages.push(message.text()));
  const observation: NetworkObservation = {
    serviceRequests,
    sockets,
    pageErrors,
    consoleMessages,
    expectNoExternal: (httpOrigins, daemonEndpoint) => {
      const daemonOrigin = new URL(daemonEndpoint.replace(/^ws/, 'http')).origin;
      for (const url of serviceRequests) {
        const origin = new URL(url).origin;
        expect(httpOrigins, `unexpected service request ${url}`).toContain(origin);
      }
      for (const url of allRequests) {
        const origin = new URL(url).origin;
        expect([...httpOrigins, daemonOrigin], `unexpected network request ${url}`).toContain(
          origin,
        );
      }
      for (const url of sockets) {
        expect(url.replace(/\/$/, ''), `unexpected websocket ${url}`).toBe(daemonEndpoint);
      }
      expect(pageErrors).toEqual([]);
    },
    expectSilent: () => {
      expect(serviceRequests).toEqual([]);
      expect(sockets).toEqual([]);
      expect(pageErrors).toEqual([]);
    },
    expectNoCredentialLeak: async (token) => {
      expect(page.url()).not.toContain(token);
      expect(await page.locator('body').innerText()).not.toContain(token);
      expect(consoleMessages.join('\n')).not.toContain(token);
      const storage = await page.evaluate(() => ({
        local: Object.entries(localStorage),
        session: Object.entries(sessionStorage),
        cookies: document.cookie,
      }));
      expect(JSON.stringify(storage)).not.toContain(token);
      expect(allRequests.join('\n')).not.toContain(token);
      expect(sockets.join('\n')).not.toContain(token);
    },
  };
  return observation;
}

export const test = base.extend<{ daemon: DaemonHandle }>({
  // Playwright requires fixture callbacks to destructure their dependencies.
  // eslint-disable-next-line no-empty-pattern
  daemon: async ({}, use) => {
    const daemon = await startIsolatedDaemon();
    try {
      await use(daemon);
    } finally {
      await daemon.dispose();
    }
  },
});

export { expect };
