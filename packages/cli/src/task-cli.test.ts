import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { RUNTIME_PROTOCOL_VERSION } from '@ophinion/protocol/runtime/descriptor';
import {
  PROGRAM_AUTHORING_TOOLS,
  PROGRAM_TASK_MCP_URL_ENV,
  PROGRAM_TASK_TOKEN_ENV,
  buildProgramDocument,
  diffProgramAgainstGraph,
  parseProgramDocument,
  serializeProgramDocument,
  type ProgramConcept,
  type ProgramGraphConcept,
} from '@ophinion/program';
import { CLI_EXIT_CODES, runCli, type CliIo } from './cli.js';

const TASK_TOKEN = 'task-token-secret-value-123';
const OWNER_TOKEN = 'owner-token-secret-value-456';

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
    {
      id: 'javascript-hoisting',
      title: 'Hoisting',
      prerequisites: ['javascript-scope'],
    },
  ],
};

const BASE_CONCEPTS: ProgramGraphConcept[] = [
  {
    id: 'javascript-scope',
    title: 'Old lexical scope',
    description: 'Old description',
    topic: 'javascript',
    prerequisites: [],
  },
  {
    id: 'javascript-closures',
    title: 'Closures',
    topic: 'javascript',
    prerequisites: ['javascript-scope'],
  },
];

interface TaskRequestBody {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: {
    name?: unknown;
    arguments?: Record<string, unknown>;
  };
}

interface TaskRequestRecord {
  method: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: TaskRequestBody | undefined;
}

type FixtureReply =
  | {
      kind: 'tool';
      value?: unknown;
      rawText?: string;
      isError?: boolean;
      errorCode?: string;
    }
  | { kind: 'http'; status: number; body: unknown }
  | { kind: 'hang' };

interface FixtureHandleContext {
  name: string;
  args: Record<string, unknown>;
  id: unknown;
}

interface TaskFixtureState {
  concepts: ProgramGraphConcept[];
  syncId: number;
}

interface TaskFixtureOptions {
  token?: string;
  concepts?: ProgramGraphConcept[];
  handle?: (context: FixtureHandleContext) => FixtureReply | undefined;
  hang?: boolean;
}

interface TaskFixture {
  readonly url: string;
  readonly token: string;
  readonly requests: TaskRequestRecord[];
  readonly state: TaskFixtureState;
  close(): Promise<void>;
}

const tempDirs: string[] = [];
const openFixtures: TaskFixture[] = [];

async function tempDir(prefix = 'ophinion-task-cli-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

function taskEnv(url: string, token: string = TASK_TOKEN): NodeJS.ProcessEnv {
  return {
    [PROGRAM_TASK_MCP_URL_ENV]: url,
    [PROGRAM_TASK_TOKEN_ENV]: token,
  };
}

async function writeDocument(dir: string, name: string, content: unknown): Promise<string> {
  const path = join(dir, name);
  await writeFile(
    path,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
  );
  return path;
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function checkReply(state: TaskFixtureState, args: Record<string, unknown>): FixtureReply {
  const parsed = parseProgramDocument(JSON.stringify(args['document'] ?? null));
  if (!parsed.ok) return { kind: 'tool', value: { ok: false, diagnostics: parsed.errors } };
  const diff = diffProgramAgainstGraph(parsed.document, state.concepts);
  return { kind: 'tool', value: { ok: true, document: parsed.document, diff } };
}

function applyStateConcepts(state: TaskFixtureState, concepts: readonly ProgramConcept[]): void {
  const byId = new Map(state.concepts.map((concept) => [concept.id, concept]));
  for (const concept of concepts) {
    byId.set(concept.id, {
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: [...concept.prerequisites],
    });
  }
  state.concepts = [...byId.values()];
}

function applyReply(state: TaskFixtureState, args: Record<string, unknown>): FixtureReply {
  const parsed = parseProgramDocument(JSON.stringify(args['document'] ?? null));
  if (!parsed.ok) return { kind: 'tool', value: { ok: false, diagnostics: parsed.errors } };
  const diff = diffProgramAgainstGraph(parsed.document, state.concepts);
  applyStateConcepts(state, parsed.document.concepts);
  state.syncId += 1;
  return {
    kind: 'tool',
    value: {
      ok: true,
      document: parsed.document,
      diff,
      summary: diff.summary,
      transaction: { status: 'accepted', syncId: state.syncId },
    },
  };
}

function defaultReply(
  state: TaskFixtureState,
  name: string,
  args: Record<string, unknown>,
): FixtureReply {
  if (name === PROGRAM_AUTHORING_TOOLS.check.wire) return checkReply(state, args);
  if (name === PROGRAM_AUTHORING_TOOLS.apply.wire) return applyReply(state, args);
  if (name === PROGRAM_AUTHORING_TOOLS.export.wire) {
    const program = typeof args['program'] === 'string' ? args['program'] : undefined;
    const document = buildProgramDocument(
      { concepts: state.concepts },
      program !== undefined ? { program } : {},
    );
    return { kind: 'tool', value: { ok: true, document } };
  }
  if (name === PROGRAM_AUTHORING_TOOLS.graph.wire) {
    return {
      kind: 'tool',
      value: { ok: true, concepts: state.concepts, count: state.concepts.length },
    };
  }
  return {
    kind: 'tool',
    rawText: '[not_found] Unknown tool',
    isError: true,
    errorCode: 'not_found',
  };
}

async function startTaskFixture(options: TaskFixtureOptions = {}): Promise<TaskFixture> {
  const token = options.token ?? TASK_TOKEN;
  const state: TaskFixtureState = {
    concepts: (options.concepts ?? BASE_CONCEPTS).map((concept) => ({
      ...concept,
      prerequisites: [...concept.prerequisites],
    })),
    syncId: 0,
  };
  const requests: TaskRequestRecord[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (options.hang === true) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: TaskRequestBody | undefined;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as TaskRequestBody;
        }
      } catch {
        body = undefined;
      }
      requests.push({
        method: req.method ?? '',
        authorization: req.headers.authorization,
        contentType: req.headers['content-type'],
        body,
      });
      if (req.headers.authorization !== `Bearer ${token}`) {
        respondJson(res, 401, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: 'Unauthorized' },
        });
        return;
      }
      if (body === undefined || body.method !== 'tools/call') {
        respondJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      const name = typeof body.params?.name === 'string' ? body.params.name : '';
      const args = body.params?.arguments ?? {};
      const custom = options.handle?.({ name, args, id: body.id });
      const reply = custom ?? defaultReply(state, name, args);
      if (reply.kind === 'hang') return;
      if (reply.kind === 'http') {
        respondJson(res, reply.status, reply.body);
        return;
      }
      const text = reply.rawText ?? JSON.stringify(reply.value);
      const result: Record<string, unknown> = {
        content: [{ type: 'text', text }],
        isError: reply.isError === true,
      };
      if (reply.errorCode !== undefined) {
        result['_meta'] = { ophinion: { errorCode: reply.errorCode } };
      }
      respondJson(res, 200, { jsonrpc: '2.0', id: body.id ?? null, result });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Fixture server did not expose a TCP port');
  }
  let closed = false;
  const fixture: TaskFixture = {
    url: `http://127.0.0.1:${address.port}/mcp`,
    token,
    requests,
    state,
    close: async () => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
  openFixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of openFixtures.splice(0)) await fixture.close().catch(() => undefined);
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

function parseEnvelope(text: string): CliEnvelope {
  const parsed: unknown = JSON.parse(text);
  expect(typeof parsed).toBe('object');
  expect(parsed).not.toBeNull();
  const envelope = parsed as Record<string, unknown>;
  expect(Object.keys(envelope).sort()).toEqual(['command', 'errors', 'ok', 'result']);
  expect(Array.isArray(envelope.errors)).toBe(true);
  return envelope as unknown as CliEnvelope;
}

function expectNoStack(text: string): void {
  const stackLine = text.split('\n').some((line) => line.trimStart().startsWith('at '));
  expect(stackLine).toBe(false);
}

function expectSecretFree(text: string): void {
  expect(text).not.toContain(TASK_TOKEN);
  expect(text).not.toContain(OWNER_TOKEN);
  expectNoStack(text);
}

describe('task-mode CLI via per-task MCP endpoint', () => {
  test('runs granted check, apply, export and graph through the fixture endpoint', async () => {
    const fixture = await startTaskFixture();
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const baseIo = capture();

    const captureCheck = capture();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureCheck.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    const checkEnvelope = parseEnvelope(captureCheck.stdout());
    expect(checkEnvelope.command).toBe('program check');
    expect(checkEnvelope.result).toMatchObject({
      program: 'frontend-interview',
      summary: { created: 1, updated: 1, unchanged: 1, prerequisitesChanged: 1 },
    });
    expect(fixture.requests).toHaveLength(1);
    const checkRequest = fixture.requests[0];
    expect(checkRequest?.method).toBe('POST');
    expect(checkRequest?.authorization).toBe(`Bearer ${TASK_TOKEN}`);
    expect(checkRequest?.contentType).toContain('application/json');
    expect(checkRequest?.body).toMatchObject({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: PROGRAM_AUTHORING_TOOLS.check.wire },
    });
    expect(checkRequest?.body?.params?.arguments?.document).toMatchObject({
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: expect.arrayContaining([
        expect.objectContaining({ id: 'javascript-hoisting', topic: 'general' }),
      ]),
    });
    expect(captureCheck.stderr()).toBe('');
    expect(baseIo.output()).toBe('');
    expectSecretFree(captureCheck.output());

    const captureApply = capture();
    expect(
      await runCli(['--json', 'program', 'apply', path], {
        ...captureApply.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    const applyEnvelope = parseEnvelope(captureApply.stdout());
    expect(applyEnvelope.result).toMatchObject({
      program: 'frontend-interview',
      summary: { created: 1, updated: 1, unchanged: 1, prerequisitesChanged: 1 },
      unchanged: false,
      transaction: { status: 'accepted', syncId: 1 },
    });
    expect(fixture.requests[1]?.body?.params).toMatchObject({
      name: PROGRAM_AUTHORING_TOOLS.apply.wire,
    });
    expectSecretFree(captureApply.output());

    const captureReapply = capture();
    expect(
      await runCli(['--json', 'program', 'apply', path], {
        ...captureReapply.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    const reapplyEnvelope = parseEnvelope(captureReapply.stdout());
    expect(reapplyEnvelope.result).toMatchObject({
      unchanged: true,
      summary: { created: 0, updated: 0, unchanged: 3, prerequisitesChanged: 0 },
      transaction: { status: 'accepted', syncId: 2 },
    });

    const captureExport = capture();
    expect(
      await runCli(['--json', 'program', 'export', '--program', 'exported'], {
        ...captureExport.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    const exportEnvelope = parseEnvelope(captureExport.stdout());
    expect(exportEnvelope.result).toMatchObject({
      program: 'exported',
      conceptCount: 3,
      written: false,
    });
    const exported = parseProgramDocument(JSON.stringify(exportEnvelope.result?.document));
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error('Expected exported document to validate');
    expect(exported.document.program).toBe('exported');
    expect(exported.document.concepts.map((concept) => concept.id)).toEqual([
      'javascript-closures',
      'javascript-hoisting',
      'javascript-scope',
    ]);
    expect(fixture.requests[3]?.body?.params).toEqual({
      name: PROGRAM_AUTHORING_TOOLS.export.wire,
      arguments: { program: 'exported' },
    });

    const captureExportRaw = capture();
    expect(
      await runCli(['program', 'export', '--program', 'raw'], {
        ...captureExportRaw.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    expect(serializeProgramDocument(exported.document).startsWith('{')).toBe(true);
    expect(parseProgramDocument(captureExportRaw.stdout()).ok).toBe(true);

    const captureGraph = capture();
    expect(
      await runCli(['--json', 'graph', 'show'], {
        ...captureGraph.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    const graphEnvelope = parseEnvelope(captureGraph.stdout());
    expect(graphEnvelope.command).toBe('graph show');
    const graphResult = graphEnvelope.result as {
      count: number;
      concepts: Array<{ id: string }>;
    };
    expect(graphResult.count).toBe(3);
    expect(graphResult.concepts.map((concept) => concept.id)).toEqual([
      'javascript-closures',
      'javascript-hoisting',
      'javascript-scope',
    ]);
    expect(fixture.requests[5]?.body?.params).toEqual({
      name: PROGRAM_AUTHORING_TOOLS.graph.wire,
      arguments: {},
    });
    expectSecretFree(captureGraph.output());
  });

  test('returns local validation and tool diagnostics as exit 1 without mutating state', async () => {
    const dir = await tempDir();
    const invalidPath = await writeDocument(dir, 'invalid.json', {
      schemaVersion: 1,
      program: 'frontend-interview',
      concepts: [{ id: 'a', title: '' }],
    });
    const fixture = await startTaskFixture();
    const captureLocal = capture();
    expect(
      await runCli(['--json', 'program', 'check', invalidPath], {
        ...captureLocal.io,
        env: taskEnv(fixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.invalid);
    expect(parseEnvelope(captureLocal.stdout()).errors[0]).toMatchObject({
      code: 'program.blank_field',
      path: 'concepts[0].title',
    });
    expect(fixture.requests).toHaveLength(0);

    const diagnosticFixture = await startTaskFixture({
      handle: () => ({
        kind: 'tool',
        value: {
          ok: false,
          diagnostics: [
            {
              code: 'program.unresolved_prerequisite',
              message: 'Prerequisite is missing',
              path: 'concepts[0].prerequisites[0]',
              conceptId: 'a',
            },
          ],
        },
      }),
    });
    const validPath = await writeDocument(dir, 'valid.json', VALID_DOCUMENT);
    const captureDiagnostics = capture();
    expect(
      await runCli(['--json', 'program', 'check', validPath], {
        ...captureDiagnostics.io,
        env: taskEnv(diagnosticFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.invalid);
    const envelope = parseEnvelope(captureDiagnostics.stdout());
    expect(envelope).toMatchObject({ ok: false, command: 'program check', result: null });
    expect(envelope.errors).toEqual([
      {
        code: 'program.unresolved_prerequisite',
        message: 'Prerequisite is missing',
        path: 'concepts[0].prerequisites[0]',
        conceptId: 'a',
      },
    ]);
  });

  test('maps ungranted tools, daemon errors and revoked tokens to stable exit codes', async () => {
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);

    const ungrantedFixture = await startTaskFixture({
      handle: () => ({
        kind: 'tool',
        rawText: '[permission_denied] Tool call is not granted',
        isError: true,
        errorCode: 'permission_denied',
      }),
    });
    const captureDenied = capture();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureDenied.io,
        env: taskEnv(ungrantedFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    const deniedEnvelope = parseEnvelope(captureDenied.stdout());
    expect(deniedEnvelope.errors[0]).toMatchObject({
      code: 'task.permission_denied',
      message: 'Tool call is not granted',
    });
    expectSecretFree(captureDenied.output());

    const plainDeniedFixture = await startTaskFixture({
      handle: () => ({
        kind: 'tool',
        rawText: 'Tool call denied: permission not granted',
        isError: true,
      }),
    });
    const capturePlainDenied = capture();
    expect(
      await runCli(['--json', 'program', 'apply', path], {
        ...capturePlainDenied.io,
        env: taskEnv(plainDeniedFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(parseEnvelope(capturePlainDenied.stdout()).errors[0]?.code).toBe(
      'task.permission_denied',
    );
    expectSecretFree(capturePlainDenied.output());

    const refusedFixture = await startTaskFixture({
      handle: () => ({
        kind: 'tool',
        isError: true,
        value: {
          ok: false,
          error: {
            code: 'conflict',
            message: 'Program refused',
            domainCode: 'learning.prerequisite_cycle',
          },
        },
      }),
    });
    const captureRefused = capture();
    expect(
      await runCli(['--json', 'program', 'apply', path], {
        ...captureRefused.io,
        env: taskEnv(refusedFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.refused);
    const refusedEnvelope = parseEnvelope(captureRefused.stdout());
    expect(refusedEnvelope.errors).toEqual([
      { code: 'learning.prerequisite_cycle', message: 'Program refused' },
    ]);

    const notFoundFixture = await startTaskFixture({
      handle: () => ({
        kind: 'tool',
        value: { ok: false, error: { code: 'not_found', message: 'Program not found' } },
      }),
    });
    const captureNotFound = capture();
    expect(
      await runCli(['--json', 'program', 'apply', path], {
        ...captureNotFound.io,
        env: taskEnv(notFoundFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.refused);
    expect(parseEnvelope(captureNotFound.stdout()).errors[0]?.code).toBe('task.not_found');

    const protocolFixture = await startTaskFixture({
      handle: () => ({
        kind: 'http',
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32603, message: `Internal error ${TASK_TOKEN}` },
        },
      }),
    });
    const captureProtocol = capture();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureProtocol.io,
        env: taskEnv(protocolFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.internal);
    expect(parseEnvelope(captureProtocol.stdout()).errors[0]?.code).toBe('task.protocol_error');
    expectSecretFree(captureProtocol.output());

    const malformedFixture = await startTaskFixture({
      handle: () => ({ kind: 'tool', rawText: 'not json' }),
    });
    const captureMalformed = capture();
    expect(
      await runCli(['--json', 'graph', 'show'], {
        ...captureMalformed.io,
        env: taskEnv(malformedFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.internal);
    expect(parseEnvelope(captureMalformed.stdout()).errors[0]?.code).toBe('task.protocol_error');

    const validFixture = await startTaskFixture();
    const revokedToken = 'revoked-task-token-value-789';
    const captureRevoked = capture();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureRevoked.io,
        env: taskEnv(validFixture.url, revokedToken),
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    const revokedEnvelope = parseEnvelope(captureRevoked.stdout());
    expect(revokedEnvelope.errors[0]?.code).toBe('task.unauthorized');
    expect(captureRevoked.output()).not.toContain(revokedToken);
    expect(captureRevoked.output()).not.toContain(TASK_TOKEN);
    expectNoStack(captureRevoked.output());
    expect(validFixture.requests[0]?.authorization).toBe(`Bearer ${revokedToken}`);

    const forbiddenFixture = await startTaskFixture({
      handle: () => ({
        kind: 'http',
        status: 403,
        body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Forbidden' } },
      }),
    });
    const captureForbidden = capture();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureForbidden.io,
        env: taskEnv(forbiddenFixture.url),
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(parseEnvelope(captureForbidden.stdout()).errors[0]?.code).toBe('task.permission_denied');
  });

  test('fails safely for partial or empty task env without owner fallback', async () => {
    const fixture = await startTaskFixture();
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const envs: Array<NodeJS.ProcessEnv> = [
      { [PROGRAM_TASK_MCP_URL_ENV]: fixture.url },
      { [PROGRAM_TASK_TOKEN_ENV]: TASK_TOKEN },
      { [PROGRAM_TASK_MCP_URL_ENV]: '', [PROGRAM_TASK_TOKEN_ENV]: TASK_TOKEN },
      { [PROGRAM_TASK_MCP_URL_ENV]: fixture.url, [PROGRAM_TASK_TOKEN_ENV]: '' },
      { [PROGRAM_TASK_MCP_URL_ENV]: 'not-a-url', [PROGRAM_TASK_TOKEN_ENV]: TASK_TOKEN },
      { [PROGRAM_TASK_MCP_URL_ENV]: 'ftp://127.0.0.1/mcp', [PROGRAM_TASK_TOKEN_ENV]: TASK_TOKEN },
    ];
    for (const env of envs) {
      const runCapture = capture();
      expect(
        await runCli(['--json', 'program', 'check', path], {
          ...runCapture.io,
          env,
        }),
      ).toBe(CLI_EXIT_CODES.unavailable);
      const envelope = parseEnvelope(runCapture.stdout());
      expect(envelope.errors[0]?.code).toBe('task.unavailable');
      expectSecretFree(runCapture.output());
    }
    expect(fixture.requests).toHaveLength(0);

    const statusCapture = capture();
    expect(
      await runCli(['--json', 'daemon', 'status'], {
        ...statusCapture.io,
        env: { [PROGRAM_TASK_MCP_URL_ENV]: fixture.url },
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(parseEnvelope(statusCapture.stdout()).errors[0]?.code).toBe('task.owner_only');
    expect(fixture.requests).toHaveLength(0);
  });

  test('isolates the owner token file and owner endpoint in task mode', async () => {
    const fixture = await startTaskFixture();
    const ownerDataDir = await tempDir();
    const runtimeDir = join(ownerDataDir, 'runtime');
    await mkdir(runtimeDir, { mode: 0o700 });
    await chmod(runtimeDir, 0o700);
    const ownerSocketPath = join(runtimeDir, 'daemon.sock');
    const tokenPath = join(runtimeDir, 'token');
    await writeFile(tokenPath, OWNER_TOKEN, { mode: 0o600 });
    await chmod(tokenPath, 0o000);
    await writeFile(
      join(runtimeDir, 'instance.json'),
      `${JSON.stringify({
        pid: 424242,
        startedAt: '2026-12-26T00:00:00.000Z',
        endpoint: { kind: 'unix', path: ownerSocketPath },
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        serverVersion: '0.1.0-test',
        desktopManaged: false,
      })}\n`,
      { mode: 0o600 },
    );
    let ownerConnections = 0;
    const trap = createNetServer((socket) => {
      ownerConnections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      trap.once('error', reject);
      trap.listen(ownerSocketPath, () => resolve());
    });
    try {
      const dir = await tempDir();
      const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
      const captureCheck = capture();
      expect(
        await runCli(['--json', '--data-dir', ownerDataDir, 'program', 'check', path], {
          ...captureCheck.io,
          env: taskEnv(fixture.url),
        }),
      ).toBe(CLI_EXIT_CODES.success);
      expect(parseEnvelope(captureCheck.stdout()).ok).toBe(true);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]?.authorization).toBe(`Bearer ${TASK_TOKEN}`);
      expect(captureCheck.output()).not.toContain(OWNER_TOKEN);
      expect(captureCheck.output()).not.toContain(TASK_TOKEN);
      expect(ownerConnections).toBe(0);

      const captureGraph = capture();
      expect(
        await runCli(['--json', '--data-dir', ownerDataDir, 'graph', 'show'], {
          ...captureGraph.io,
          env: taskEnv(fixture.url),
        }),
      ).toBe(CLI_EXIT_CODES.success);
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.requests[1]?.authorization).toBe(`Bearer ${TASK_TOKEN}`);
      expectSecretFree(captureGraph.output());
      expect(ownerConnections).toBe(0);

      const captureStatus = capture();
      expect(
        await runCli(['--json', '--data-dir', ownerDataDir, 'daemon', 'status'], {
          ...captureStatus.io,
          env: taskEnv(fixture.url),
        }),
      ).toBe(CLI_EXIT_CODES.unavailable);
      const statusEnvelope = parseEnvelope(captureStatus.stdout());
      expect(statusEnvelope.errors[0]?.code).toBe('task.owner_only');
      expectSecretFree(captureStatus.output());
      expect(fixture.requests).toHaveLength(2);
      expect(ownerConnections).toBe(0);
      expect(await readFile(join(runtimeDir, 'instance.json'), 'utf8')).toContain(ownerSocketPath);
    } finally {
      await new Promise<void>((resolve) => {
        trap.close(() => resolve());
      });
    }
  });

  test('keeps lint offline in task mode and maps timeouts to unavailable', async () => {
    const dir = await tempDir();
    const path = await writeDocument(dir, 'program.json', VALID_DOCUMENT);
    const captureLint = capture();
    expect(
      await runCli(['--json', 'program', 'lint', path], {
        ...captureLint.io,
        env: taskEnv('not-a-url', ''),
      }),
    ).toBe(CLI_EXIT_CODES.success);
    expect(parseEnvelope(captureLint.stdout()).result).toEqual({
      valid: true,
      program: 'frontend-interview',
      conceptCount: 3,
    });

    const hangFixture = await startTaskFixture({ hang: true });
    const captureTimeout = capture();
    const started = Date.now();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureTimeout.io,
        env: taskEnv(hangFixture.url),
        taskRequestTimeoutMs: 50,
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(parseEnvelope(captureTimeout.stdout()).errors[0]?.code).toBe('task.unavailable');
    expectSecretFree(captureTimeout.output());

    const captureNetwork = capture();
    expect(
      await runCli(['--json', 'program', 'check', path], {
        ...captureNetwork.io,
        env: taskEnv('http://127.0.0.1:1/mcp'),
        taskFetch: async () => {
          throw new Error('network down');
        },
      }),
    ).toBe(CLI_EXIT_CODES.unavailable);
    expect(parseEnvelope(captureNetwork.stdout()).errors[0]?.code).toBe('task.unavailable');
  });
});
