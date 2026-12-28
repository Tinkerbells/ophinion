import { createServer, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { parseProgramDocument, serializeProgramDocument } from '@ophinion/program';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import {
  RUNTIME_ERROR_TYPE,
  RUNTIME_HELLO_TYPE,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_WELCOME_TYPE,
} from '@ophinion/protocol/runtime/descriptor';
import type { SyncErrorEnvelope } from '@ophinion/protocol/sync/descriptor';
import { CLI_EXIT_CODES, runCli, type CliIo } from './cli.js';
import { writeFileAtomic } from './document-io.js';

const VALID_DOCUMENT = {
  schemaVersion: 1,
  program: 'frontend-interview',
  concepts: [
    {
      id: 'javascript-scope',
      title: 'Lexical scope',
      description: 'Explain how closures capture bindings.',
      topic: 'javascript',
      prerequisites: [],
    },
    {
      id: 'javascript-closures',
      title: 'Closures',
      topic: 'javascript',
      prerequisites: ['javascript-scope'],
    },
  ],
};

const SECRET_TOKEN = 'runtime-secret-token-value';

function conceptView(
  input: {
    id: string;
    title: string;
    description?: string;
    topic?: string;
    prerequisites?: string[];
  },
  existing?: LearningConceptView,
): LearningConceptView {
  return {
    id: input.id,
    title: input.title,
    ...(input.description !== undefined ? { description: input.description } : {}),
    topic: input.topic ?? 'general',
    prerequisites: [...(input.prerequisites ?? [])],
    mastery: existing?.mastery ?? 'unseen',
    masterySource: existing?.masterySource ?? null,
    stage: existing?.stage ?? 0,
    intervalDays: existing?.intervalDays ?? 0,
    dueAt: existing?.dueAt ?? null,
    needsReexplanation: existing?.needsReexplanation ?? false,
    attemptCount: existing?.attemptCount ?? 0,
    lastAttemptAt: existing?.lastAttemptAt ?? null,
    lastOutcome: existing?.lastOutcome ?? null,
    unlocked: existing?.unlocked ?? (input.prerequisites ?? []).length === 0,
    unmetPrerequisites: existing?.unmetPrerequisites ?? [],
  };
}

const BASE_CONCEPTS: LearningConceptView[] = [
  conceptView({
    id: 'javascript-scope',
    title: 'Old lexical scope',
    description: 'Old description',
    topic: 'javascript',
    prerequisites: [],
  }),
  conceptView({
    id: 'javascript-closures',
    title: 'Closures',
    topic: 'javascript',
    prerequisites: ['javascript-scope'],
  }),
];

interface FixtureOptions {
  expectedToken?: string;
  tokenFileContent?: string;
  writeToken?: boolean;
  tokenMode?: number;
  concepts?: LearningConceptView[];
  transactionStatus?: 'accepted' | 'rejected';
  rejection?: SyncErrorEnvelope;
  graphError?: SyncErrorEnvelope;
}

interface TransactionRequest {
  document: unknown;
}

interface Fixture {
  readonly dataDir: string;
  readonly socketPath: string;
  readonly token: string;
  readonly hellos: Array<Record<string, unknown>>;
  readonly graphRequests: Array<Record<string, unknown>>;
  readonly transactionRequests: TransactionRequest[];
  concepts: LearningConceptView[];
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];
const tempDirs: string[] = [];

async function tempDir(prefix = 'ophinion-cli-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rawDataToText(data: RawData | string): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function capture(): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
  output: () => string;
} {
  let out = '';
  let err = '';
  return {
    io: {
      env: {},
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    },
    stdout: () => out,
    stderr: () => err,
    output: () => out + err,
  };
}

interface FixtureMessageState {
  options: FixtureOptions;
  token: string;
  hellos: Array<Record<string, unknown>>;
  graphRequests: Array<Record<string, unknown>>;
  transactionRequests: TransactionRequest[];
  fixtureConcepts: LearningConceptView[];
  syncId: { value: number };
}

function sendFixture(ws: WebSocket, type: string, payload: unknown): void {
  ws.send(JSON.stringify({ type, payload }));
}

function handleFixtureHello(
  ws: WebSocket,
  message: Record<string, unknown>,
  state: FixtureMessageState,
): void {
  state.hellos.push(message);
  const requestId = message.requestId;
  if (typeof requestId !== 'string') return;
  if (message.token === state.token) {
    sendFixture(ws, RUNTIME_WELCOME_TYPE, {
      requestId,
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.1.0-test',
      connectionId: 'fixture-connection',
      daemonId: 'fixture-daemon',
    });
    return;
  }
  sendFixture(ws, RUNTIME_ERROR_TYPE, {
    requestId,
    error: {
      code: 'unauthorized',
      message: 'Runtime token is invalid',
      retryable: false,
      domainCode: 'runtime.token',
    },
  });
  ws.close(1008, 'unauthorized');
}

function handleFixtureGraphSync(
  ws: WebSocket,
  message: Record<string, unknown>,
  state: FixtureMessageState,
): void {
  const requestId = message.requestId;
  if (typeof requestId !== 'string') return;
  state.graphRequests.push(message);
  if (state.options.graphError !== undefined) {
    sendFixture(ws, 'learning.graph.sync.response', {
      requestId,
      error: state.options.graphError,
    });
    return;
  }
  sendFixture(ws, 'learning.graph.sync.response', {
    requestId,
    sync: {
      mode: 'snapshot',
      epoch: 'fixture-epoch',
      headSyncId: state.syncId.value,
    },
    snapshot: {
      items: state.fixtureConcepts.map((value, index) => ({
        syncId: index + 1,
        value,
      })),
      meta: { total: state.fixtureConcepts.length },
    },
    error: null,
  });
}

function handleFixtureTransaction(
  ws: WebSocket,
  message: Record<string, unknown>,
  state: FixtureMessageState,
): void {
  const requestId = message.requestId;
  const transactionId = message.transactionId;
  if (typeof requestId !== 'string' || typeof transactionId !== 'number') return;
  const intent = message.intent as { document?: unknown } | undefined;
  state.transactionRequests.push({ document: intent?.document });
  if (state.options.transactionStatus === 'rejected' || state.options.rejection !== undefined) {
    sendFixture(ws, 'learning.program.transaction.response', {
      requestId,
      transactionId,
      status: 'rejected',
      syncId: null,
      error: state.options.rejection ?? {
        code: 'rejected',
        message: 'Program refused',
        retryable: false,
        domainCode: 'learning.invalid_program',
      },
    });
    return;
  }
  const parsed = parseProgramDocument(JSON.stringify(intent?.document ?? null));
  if (parsed.ok) {
    state.fixtureConcepts.length = 0;
    for (const concept of parsed.document.concepts) {
      const existing = (state.options.concepts ?? []).find((entry) => entry.id === concept.id);
      state.fixtureConcepts.push(conceptView(concept, existing));
    }
  }
  state.syncId.value += 1;
  sendFixture(ws, 'learning.program.transaction.response', {
    requestId,
    transactionId,
    status: 'accepted',
    syncId: state.syncId.value,
    error: null,
  });
}

function handleFixtureMessage(
  ws: WebSocket,
  message: Record<string, unknown>,
  state: FixtureMessageState,
): void {
  if (message.type === RUNTIME_HELLO_TYPE) {
    handleFixtureHello(ws, message, state);
    return;
  }
  if (message.type === 'learning.graph.sync.request') {
    handleFixtureGraphSync(ws, message, state);
    return;
  }
  if (message.type === 'learning.program.transaction.request') {
    handleFixtureTransaction(ws, message, state);
  }
}

async function writeDocument(dir: string, name: string, content: unknown): Promise<string> {
  const path = join(dir, name);
  await writeFile(
    path,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
  return path;
}

async function startFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const dataDir = await tempDir();
  const runtimeDir = join(dataDir, 'runtime');
  await mkdir(runtimeDir, { mode: 0o700 });
  await chmod(runtimeDir, 0o700);
  const socketPath = join(runtimeDir, 'daemon.sock');
  const token = options.expectedToken ?? SECRET_TOKEN;
  if (options.writeToken !== false) {
    const tokenPath = join(runtimeDir, 'token');
    await writeFile(tokenPath, options.tokenFileContent ?? token, { mode: 0o600 });
    await chmod(tokenPath, options.tokenMode ?? 0o600);
  }
  await writeFile(
    join(runtimeDir, 'instance.json'),
    `${JSON.stringify({
      pid: process.pid,
      startedAt: '2026-12-26T00:00:00.000Z',
      endpoint: { kind: 'unix', path: socketPath },
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      serverVersion: '0.1.0-test',
      desktopManaged: false,
    })}\n`,
    { mode: 0o600 },
  );

  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  const hellos: Array<Record<string, unknown>> = [];
  const graphRequests: Array<Record<string, unknown>> = [];
  const transactionRequests: TransactionRequest[] = [];
  const fixtureConcepts: LearningConceptView[] = options.concepts ?? [...BASE_CONCEPTS];
  const messageState: FixtureMessageState = {
    options,
    token,
    hellos,
    graphRequests,
    transactionRequests,
    fixtureConcepts,
    syncId: { value: 0 },
  };

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(request, socket, head, (ws) => {
      sockets.add(ws);
      ws.on('close', () => sockets.delete(ws));
      ws.on('message', (data) => {
        let message: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(rawDataToText(data));
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
          message = parsed as Record<string, unknown>;
        } catch {
          return;
        }
        handleFixtureMessage(ws, message, messageState);
      });
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => resolveListen());
  });

  const fixture: Fixture = {
    dataDir,
    socketPath,
    token,
    hellos,
    graphRequests,
    transactionRequests,
    concepts: fixtureConcepts,
    close: async () => {
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
      await rm(dataDir, { recursive: true, force: true });
    },
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close().catch(() => undefined);
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

interface CliEnvelope {
  ok: boolean;
  command: string;
  result: Record<string, unknown> | null;
  errors: Array<{ code: string; message: string; path?: string; conceptId?: string }>;
}

function expectNoStack(text: string): void {
  const stackLine = text.split('\n').some((line) => line.trimStart().startsWith('at '));
  expect(stackLine).toBe(false);
}

function parseEnvelope(text: string): CliEnvelope {
  const parsed: unknown = JSON.parse(text);
  expect(typeof parsed).toBe('object');
  expect(parsed).not.toBeNull();
  const envelope = parsed as Record<string, unknown>;
  expect(Object.keys(envelope).sort()).toEqual(['command', 'errors', 'ok', 'result']);
  expect(Array.isArray(envelope.errors)).toBe(true);
  return envelope as unknown as CliEnvelope;
}

describe('CLI usage and lint', () => {
  test('prints help and rejects unknown or malformed usage with exit 1', async () => {
    const captureHelp = capture();
    expect(await runCli(['--help'], captureHelp.io)).toBe(CLI_EXIT_CODES.success);
    expect(captureHelp.stdout()).toContain('ophinion program lint <file>');
    expect(captureHelp.stderr()).toBe('');

    const captureMissing = capture();
    expect(await runCli([], captureMissing.io)).toBe(CLI_EXIT_CODES.invalid);
    expect(captureMissing.stdout()).toBe('');
    expect(captureMissing.stderr()).toContain('cli.invalid_usage');

    const captureJson = capture();
    expect(await runCli(['--json', 'program', 'nope'], captureJson.io)).toBe(
      CLI_EXIT_CODES.invalid,
    );
    const envelope = parseEnvelope(captureJson.stdout());
    expect(envelope).toMatchObject({ ok: false, command: 'ophinion', result: null });
    expect(envelope.errors[0]?.code).toBe('cli.invalid_usage');
    expect(captureJson.stderr()).toBe('');

    const captureMalformed = capture();
    expect(await runCli(['--json', '--data-dir'], captureMalformed.io)).toBe(
      CLI_EXIT_CODES.invalid,
    );
    expect(parseEnvelope(captureMalformed.stdout()).errors[0]?.code).toBe('cli.invalid_usage');
  });

  test('lints offline without a daemon and reports all diagnostics in human and JSON modes', async () => {
    const dir = await tempDir();
    const validPath = await writeDocument(dir, 'valid.json', VALID_DOCUMENT);
    const captureValid = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', join(dir, 'missing-daemon'), 'program', 'lint', validPath],
        captureValid.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    const validEnvelope = parseEnvelope(captureValid.stdout());
    expect(validEnvelope).toEqual({
      ok: true,
      command: 'program lint',
      result: {
        valid: true,
        program: 'frontend-interview',
        conceptCount: 2,
      },
      errors: [],
    });
    expect(captureValid.stderr()).toBe('');

    const invalidPath = await writeDocument(dir, 'invalid.json', {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        { id: 'a', title: '' },
        { id: 'b', title: 'B', prerequisites: ['missing'] },
        { id: 'b', title: 'B2' },
      ],
    });
    const captureInvalid = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', join(dir, 'missing-daemon'), 'program', 'lint', invalidPath],
        captureInvalid.io,
      ),
    ).toBe(CLI_EXIT_CODES.invalid);
    const invalidEnvelope = parseEnvelope(captureInvalid.stdout());
    expect(invalidEnvelope.ok).toBe(false);
    expect(invalidEnvelope.result).toBeNull();
    const codes = invalidEnvelope.errors.map((error) => error.code);
    expect(codes).toContain('program.blank_field');
    expect(codes).toContain('program.unresolved_prerequisite');
    expect(codes).toContain('program.duplicate_concept_id');
    expect(invalidEnvelope.errors.some((error) => error.path === 'concepts[0].title')).toBe(true);
    expect(invalidEnvelope.errors.some((error) => error.conceptId === 'b')).toBe(true);

    const captureHuman = capture();
    expect(
      await runCli(['program', 'lint', invalidPath], {
        ...captureHuman.io,
        env: {},
      }),
    ).toBe(CLI_EXIT_CODES.invalid);
    expect(captureHuman.stdout()).toBe('');
    expect(captureHuman.stderr()).toContain('program.blank_field');
    expect(captureHuman.stderr()).toContain('[concepts[0].title]');

    const parsePath = await writeDocument(dir, 'broken.json', '{"schemaVersion": 1,');
    const captureParse = capture();
    expect(await runCli(['--json', 'program', 'lint', parsePath], captureParse.io)).toBe(
      CLI_EXIT_CODES.invalid,
    );
    expect(parseEnvelope(captureParse.stdout()).errors[0]).toMatchObject({
      code: 'program.invalid_json',
      path: '$',
    });

    const captureMissingFile = capture();
    expect(
      await runCli(
        ['--json', 'program', 'lint', join(dir, 'does-not-exist.json')],
        captureMissingFile.io,
      ),
    ).toBe(CLI_EXIT_CODES.invalid);
    expect(parseEnvelope(captureMissingFile.stdout()).errors[0]?.code).toBe('program.read_failed');
  });
});

describe('CLI daemon-backed commands', () => {
  test('checks a document against the live graph without mutation in JSON and human modes', async () => {
    const fixture = await startFixture({
      concepts: BASE_CONCEPTS,
    });
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [
        {
          id: 'javascript-scope',
          title: 'Lexical scope',
          description: 'Old description',
          topic: 'javascript',
        },
        {
          id: 'javascript-closures',
          title: 'Closures',
          topic: 'javascript',
          prerequisites: ['javascript-scope'],
        },
        {
          id: 'javascript-hoisting',
          title: 'Hoisting',
          topic: 'javascript',
          prerequisites: ['javascript-scope'],
        },
      ],
    });
    const captureCheck = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'check', path],
        captureCheck.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    const envelope = parseEnvelope(captureCheck.stdout());
    expect(envelope.command).toBe('program check');
    expect(envelope.result).toMatchObject({
      program: 'frontend-interview',
      summary: {
        created: 1,
        updated: 1,
        unchanged: 1,
        prerequisitesChanged: 1,
      },
    });
    expect(fixture.graphRequests).toHaveLength(1);
    expect(fixture.transactionRequests).toHaveLength(0);

    const captureHuman = capture();
    expect(
      await runCli(['program', 'check', `--data-dir=${fixture.dataDir}`, path], captureHuman.io),
    ).toBe(CLI_EXIT_CODES.success);
    expect(captureHuman.stdout()).toContain('1 created, 1 updated, 1 unchanged');
    expect(captureHuman.stdout()).toContain('updated javascript-scope');
    expect(captureHuman.stdout()).toContain('created javascript-hoisting');
    expect(captureHuman.stderr()).toBe('');
  });

  test('validates check and apply documents before connecting or submitting a transaction', async () => {
    const fixture = await startFixture();
    const dir = await tempDir();
    const invalidPath = await writeDocument(dir, 'invalid.json', {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [{ id: 'a', title: '' }],
    });
    for (const command of ['check', 'apply']) {
      const captureRun = capture();
      expect(
        await runCli(
          ['--json', '--data-dir', fixture.dataDir, 'program', command, invalidPath],
          captureRun.io,
        ),
      ).toBe(CLI_EXIT_CODES.invalid);
      const envelope = parseEnvelope(captureRun.stdout());
      expect(envelope.errors[0]).toMatchObject({
        code: 'program.blank_field',
        path: 'concepts[0].title',
      });
    }
    expect(fixture.hellos).toHaveLength(0);
    expect(fixture.graphRequests).toHaveLength(0);
    expect(fixture.transactionRequests).toHaveLength(0);
  });

  test('applies a program, reports summary and unchanged reapply, and never prints the token', async () => {
    const fixture = await startFixture({ concepts: [] });
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);

    const captureApply = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'apply', path],
        captureApply.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    const appliedEnvelope = parseEnvelope(captureApply.stdout());
    expect(appliedEnvelope.result).toMatchObject({
      program: 'frontend-interview',
      summary: { created: 2, updated: 0, unchanged: 0, prerequisitesChanged: 1 },
      unchanged: false,
      transaction: { status: 'accepted', syncId: 1 },
    });
    expect(fixture.transactionRequests).toHaveLength(1);
    expect(fixture.transactionRequests[0]?.document).toMatchObject({
      schemaVersion: 1,
      program: 'frontend-interview',
    });
    expect(captureApply.output()).not.toContain(SECRET_TOKEN);
    expectNoStack(captureApply.output());

    const captureReapply = capture();
    expect(
      await runCli(['--data-dir', fixture.dataDir, 'program', 'apply', path], captureReapply.io),
    ).toBe(CLI_EXIT_CODES.success);
    expect(captureReapply.stdout()).toContain('unchanged');
    expect(captureReapply.stdout()).toContain('0 created, 0 updated, 2 unchanged');
    expect(fixture.transactionRequests).toHaveLength(2);

    const captureJsonReapply = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'apply', path],
        captureJsonReapply.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    const reapplyEnvelope = parseEnvelope(captureJsonReapply.stdout());
    expect(reapplyEnvelope.result).toMatchObject({
      unchanged: true,
      summary: { created: 0, updated: 0, unchanged: 2, prerequisitesChanged: 0 },
      transaction: { status: 'accepted', syncId: 3 },
    });
    expect(fixture.transactionRequests).toHaveLength(3);
  });

  test('maps daemon transaction refusals to exit 2 with stable error codes', async () => {
    const fixture = await startFixture({
      transactionStatus: 'rejected',
      rejection: {
        code: 'conflict',
        message: 'Prerequisite cycle detected',
        retryable: false,
        domainCode: 'learning.prerequisite_cycle',
      },
    });
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const captureRefusal = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'apply', path],
        captureRefusal.io,
      ),
    ).toBe(CLI_EXIT_CODES.refused);
    const envelope = parseEnvelope(captureRefusal.stdout());
    expect(envelope).toMatchObject({ ok: false, command: 'program apply', result: null });
    expect(envelope.errors).toEqual([
      {
        code: 'learning.prerequisite_cycle',
        message: 'Prerequisite cycle detected',
      },
    ]);

    const captureHuman = capture();
    expect(
      await runCli(['--data-dir', fixture.dataDir, 'program', 'apply', path], captureHuman.io),
    ).toBe(CLI_EXIT_CODES.refused);
    expect(captureHuman.stdout()).toBe('');
    expect(captureHuman.stderr()).toContain('learning.prerequisite_cycle');
  });

  test('maps a graph refusal on check to exit 2 without inventing an empty diff', async () => {
    const fixture = await startFixture({
      graphError: {
        code: 'conflict',
        message: 'Graph snapshot refused',
        retryable: false,
        domainCode: 'learning.graph_refused',
      },
    });
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const captureCheck = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'check', path],
        captureCheck.io,
      ),
    ).toBe(CLI_EXIT_CODES.refused);
    const envelope = parseEnvelope(captureCheck.stdout());
    expect(envelope.errors[0]?.code).toBe('learning.graph_refused');
    expect(envelope.result).toBeNull();
  });

  test('reports unavailable and unauthorized daemon errors with exit 3 and no secrets', async () => {
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const missingDataDir = join(dir, 'missing-data');
    const captureUnavailable = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', missingDataDir, 'program', 'check', path],
        captureUnavailable.io,
      ),
    ).toBe(CLI_EXIT_CODES.unavailable);
    const unavailableEnvelope = parseEnvelope(captureUnavailable.stdout());
    expect(unavailableEnvelope.errors[0]?.code).toBe('daemon.unavailable');
    expect(unavailableEnvelope.errors[0]?.message).toContain(resolve(missingDataDir));
    expect(unavailableEnvelope.errors[0]?.message).toContain('runtime');
    expect(unavailableEnvelope.result).toBeNull();

    const badTokenFixture = await startFixture({
      expectedToken: 'expected-secret-token',
      tokenFileContent: 'wrong-secret-token',
    });
    const captureUnauthorized = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', badTokenFixture.dataDir, 'program', 'check', path],
        captureUnauthorized.io,
      ),
    ).toBe(CLI_EXIT_CODES.unavailable);
    const unauthorizedEnvelope = parseEnvelope(captureUnauthorized.stdout());
    expect(unauthorizedEnvelope.errors[0]?.code).toBe('daemon.unauthorized');
    expect(captureUnauthorized.output()).not.toContain('wrong-secret-token');
    expect(captureUnauthorized.output()).not.toContain('expected-secret-token');
    expectNoStack(captureUnauthorized.output());

    const missingTokenFixture = await startFixture({ writeToken: false });
    const captureMissingToken = capture();
    expect(
      await runCli(
        ['--data-dir', missingTokenFixture.dataDir, 'program', 'apply', path],
        captureMissingToken.io,
      ),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(captureMissingToken.stderr()).toContain('daemon.unauthorized');
    expect(captureMissingToken.output()).not.toContain(SECRET_TOKEN);
  });

  test('leaves sentinel state files byte-identical when apply runs with the daemon stopped', async () => {
    const dataDir = await tempDir();
    const sentinels: Array<{ path: string; content: Buffer }> = [
      { path: join(dataDir, 'learning', 'journal.jsonl'), content: Buffer.from('{"seq":1}\n') },
      {
        path: join(dataDir, 'learning', 'snapshot.json'),
        content: Buffer.from('{"schemaVersion":2}\n'),
      },
      { path: join(dataDir, 'daemon.db'), content: Buffer.from('sqlite-sentinel-bytes') },
      { path: join(dataDir, 'settings.json'), content: Buffer.from('{"setting":true}\n') },
      {
        path: join(dataDir, 'backups', 'manifest.json'),
        content: Buffer.from('{"backup":true}\n'),
      },
    ];
    for (const sentinel of sentinels) {
      await mkdir(join(sentinel.path, '..'), { recursive: true, mode: 0o700 });
      await writeFile(sentinel.path, sentinel.content);
    }
    const runtimeDir = join(dataDir, 'runtime');
    await mkdir(runtimeDir, { mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    const stoppedSocket = join(runtimeDir, 'daemon.sock');
    await writeFile(join(runtimeDir, 'token'), SECRET_TOKEN, { mode: 0o600 });
    await writeFile(
      join(runtimeDir, 'instance.json'),
      `${JSON.stringify({
        pid: 999999,
        startedAt: '2026-12-26T00:00:00.000Z',
        endpoint: { kind: 'unix', path: stoppedSocket },
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0-test',
        desktopManaged: false,
      })}\n`,
      { mode: 0o600 },
    );
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const captureApply = capture();
    expect(
      await runCli(['--json', '--data-dir', dataDir, 'program', 'apply', path], captureApply.io),
    ).toBe(CLI_EXIT_CODES.unavailable);
    const envelope = parseEnvelope(captureApply.stdout());
    expect(envelope.errors[0]?.code).toBe('daemon.unavailable');
    expect(envelope.errors[0]?.message).toContain(resolve(dataDir));
    expect(envelope.errors[0]?.message).toContain(stoppedSocket);
    expect(captureApply.output()).not.toContain(SECRET_TOKEN);
    for (const sentinel of sentinels) {
      expect(await readFile(sentinel.path)).toEqual(sentinel.content);
    }
    await expect(access(join(dataDir, 'runtime', 'daemon.sock'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('CLI export, graph show and daemon status', () => {
  test('exports deterministically to stdout, writes atomic files, and round-trips check', async () => {
    const fixture = await startFixture({
      concepts: [
        conceptView({ id: 'z', title: 'Z', topic: 'topic', prerequisites: ['a'] }),
        conceptView({
          id: 'a',
          title: 'A',
          description: 'First',
          topic: 'general',
          prerequisites: [],
        }),
        {
          ...conceptView({ id: 'b', title: 'B', topic: 'general', prerequisites: [] }),
          mastery: 'mastered',
          attemptCount: 4,
        },
      ],
    });
    const captureFirst = capture();
    expect(
      await runCli(
        ['--data-dir', fixture.dataDir, 'program', 'export', '--program', 'exported'],
        captureFirst.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    const captureSecond = capture();
    expect(
      await runCli(
        ['--data-dir', fixture.dataDir, 'program', 'export', '--program=exported'],
        captureSecond.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    expect(captureFirst.stdout()).toBe(captureSecond.stdout());
    const parsed = parseProgramDocument(captureFirst.stdout());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('Expected exported document to validate');
    expect(parsed.document.program).toBe('exported');
    expect(parsed.document.concepts.map((concept) => concept.id)).toEqual(['a', 'b', 'z']);
    expect(parsed.document.concepts.find((concept) => concept.id === 'b')).not.toHaveProperty(
      'mastery',
    );
    expect(serializeProgramDocument(parsed.document)).toBe(captureFirst.stdout());

    const dir = await tempDir();
    const outputPath = join(dir, 'program.json');
    await writeFile(outputPath, 'old-content\n');
    const captureFile = capture();
    expect(
      await runCli(
        [
          '--data-dir',
          fixture.dataDir,
          'program',
          'export',
          '--program',
          'exported',
          '--output',
          outputPath,
        ],
        captureFile.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    expect(captureFile.stdout()).toContain('Wrote program exported (3 concepts)');
    expect(await readFile(outputPath, 'utf8')).toBe(captureFirst.stdout());
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const captureCheck = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'check', outputPath],
        captureCheck.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    expect(parseEnvelope(captureCheck.stdout()).result).toMatchObject({
      program: 'exported',
      summary: { created: 0, updated: 0, unchanged: 3, prerequisitesChanged: 0 },
    });

    const jsonOutputPath = join(dir, 'exported.json');
    const captureJsonExport = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'export', '--output', jsonOutputPath],
        captureJsonExport.io,
      ),
    ).toBe(CLI_EXIT_CODES.success);
    const jsonEnvelope = parseEnvelope(captureJsonExport.stdout());
    expect(jsonEnvelope.result).toMatchObject({
      program: 'exported-graph',
      conceptCount: 3,
      written: true,
    });
    expect(jsonEnvelope.result?.document).toBeDefined();
  });

  test('preserves an existing target and cleans temp files when export writing fails', async () => {
    const dir = await tempDir();
    const target = join(dir, 'program.json');
    await writeFile(target, 'existing-target\n');
    await expect(
      writeFileAtomic(target, 'new-content\n', {
        rename: async () => {
          throw new Error('simulated rename failure');
        },
      }),
    ).rejects.toThrow('simulated rename failure');
    expect(await readFile(target, 'utf8')).toBe('existing-target\n');
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const fixture = await startFixture();
    const captureFailure = capture();
    const io: CliIo = {
      ...captureFailure.io,
      writeOutput: async () => {
        throw new Error('simulated write failure');
      },
    };
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'export', '--output', target],
        io,
      ),
    ).toBe(CLI_EXIT_CODES.internal);
    const envelope = parseEnvelope(captureFailure.stdout());
    expect(envelope.errors[0]?.code).toBe('cli.output_failed');
    expect(await readFile(target, 'utf8')).toBe('existing-target\n');

    const captureBadId = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', fixture.dataDir, 'program', 'export', '--program', 'Bad_Id'],
        captureBadId.io,
      ),
    ).toBe(CLI_EXIT_CODES.invalid);
    expect(parseEnvelope(captureBadId.stdout()).errors[0]?.code).toBe('program.invalid_program_id');
  });

  test('shows the graph and daemon status, and fails unavailable without invented output', async () => {
    const fixture = await startFixture();
    const captureGraph = capture();
    expect(
      await runCli(['--json', '--data-dir', fixture.dataDir, 'graph', 'show'], captureGraph.io),
    ).toBe(CLI_EXIT_CODES.success);
    const graphEnvelope = parseEnvelope(captureGraph.stdout());
    expect(graphEnvelope.command).toBe('graph show');
    const graphResult = graphEnvelope.result as { count: number; concepts: Array<{ id: string }> };
    expect(graphResult.count).toBe(2);
    expect(graphResult.concepts.map((concept) => concept.id)).toEqual([
      'javascript-closures',
      'javascript-scope',
    ]);

    const captureGraphHuman = capture();
    expect(
      await runCli(['--data-dir', fixture.dataDir, 'graph', 'show'], captureGraphHuman.io),
    ).toBe(CLI_EXIT_CODES.success);
    expect(captureGraphHuman.stdout()).toContain('Graph: 2 concepts');
    expect(captureGraphHuman.stdout()).toContain('javascript-closures | Closures');

    const captureStatus = capture();
    expect(
      await runCli(['--json', '--data-dir', fixture.dataDir, 'daemon', 'status'], captureStatus.io),
    ).toBe(CLI_EXIT_CODES.success);
    const statusEnvelope = parseEnvelope(captureStatus.stdout());
    expect(statusEnvelope.command).toBe('daemon status');
    expect(statusEnvelope.result).toMatchObject({
      dataDir: resolve(fixture.dataDir),
      endpoint: { kind: 'unix', path: fixture.socketPath },
      connected: true,
      handshake: { status: 'connected', daemonId: 'fixture-daemon' },
      instance: {
        pid: process.pid,
        serverVersion: '0.1.0-test',
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
      },
    });
    expect(captureStatus.output()).not.toContain(SECRET_TOKEN);

    const captureStatusHuman = capture();
    expect(
      await runCli(['--data-dir', fixture.dataDir, 'daemon', 'status'], captureStatusHuman.io),
    ).toBe(CLI_EXIT_CODES.success);
    expect(captureStatusHuman.stdout()).toContain('Daemon connected');
    expect(captureStatusHuman.stdout()).toContain(fixture.socketPath);

    const captureUnavailableGraph = capture();
    const missingDir = join(await tempDir(), 'no-daemon');
    expect(
      await runCli(
        ['--json', '--data-dir', missingDir, 'graph', 'show'],
        captureUnavailableGraph.io,
      ),
    ).toBe(CLI_EXIT_CODES.unavailable);
    const graphErrorEnvelope = parseEnvelope(captureUnavailableGraph.stdout());
    expect(graphErrorEnvelope.result).toBeNull();
    expect(graphErrorEnvelope.errors[0]?.code).toBe('daemon.unavailable');

    const captureUnavailableStatus = capture();
    expect(
      await runCli(
        ['--json', '--data-dir', missingDir, 'daemon', 'status'],
        captureUnavailableStatus.io,
      ),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(parseEnvelope(captureUnavailableStatus.stdout()).errors[0]?.code).toBe(
      'daemon.unavailable',
    );
  });
});

describe('CLI storage boundary inspection', () => {
  test('non-test CLI sources never reference daemon storage files or direct storage access', async () => {
    const sourceDir = new URL('.', import.meta.url);
    const entries = (await readdir(sourceDir)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    expect(entries.length).toBeGreaterThan(0);
    const forbidden = [
      /daemon\.db/i,
      /journal/i,
      /snapshot/i,
      /backup/i,
      /settings/i,
      /sqlite/i,
      /@ophinion\/daemon/i,
    ];
    const fsFiles: string[] = [];
    for (const name of entries) {
      const source = await readFile(new URL(name, sourceDir), 'utf8');
      for (const pattern of forbidden) {
        expect(source, `${name} must not match ${pattern}`).not.toMatch(pattern);
      }
      if (/from\s+['"]node:fs(\/promises)?['"]/.test(source)) fsFiles.push(name);
    }
    expect(fsFiles.sort()).toEqual(['document-io.ts', 'owner-transport.ts']);
  });
});
