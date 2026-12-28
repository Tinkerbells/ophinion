// Testable command implementation for the local owner CLI. State-changing and state-reading
// commands go through the authenticated owner transport and shared client program operations.

import { join } from 'node:path';
import {
  PROGRAM_AUTHORING_TOOLS,
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  PROGRAM_TASK_TOKEN_ENV,
  parseProgramDocument,
  serializeProgramDocument,
  validateProgramDocument,
  type ProgramAuthoringToolName,
  type ProgramDiagnostic,
  type ProgramDiff,
  type ProgramDocument,
} from '@ophinion/program';
import { SyncRpcError } from '@ophinion/client/sync';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import { readProgramFile, writeFileAtomic } from './document-io.js';
import { isRecord } from './guards.js';
import {
  OwnerTransportError,
  createOwnerConnection,
  resolveOwnerDataDir,
  resolveOwnerEndpoint,
  type OwnerConnection,
  type OwnerConnectionOptions,
  type OwnerRuntimeEndpoint,
} from './owner-transport.js';
import {
  TaskTransportError,
  callTaskTool,
  createTaskToolFailure,
  hasTaskModeEnv,
} from './task-transport.js';

export const CLI_EXIT_CODES = {
  success: 0,
  invalid: 1,
  refused: 2,
  unavailable: 3,
  internal: 4,
} as const;

const MESSAGE_MAX_LENGTH = 512;

export interface CliError {
  code: string;
  message: string;
  path?: string;
  conceptId?: string;
}

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  createConnection?: (options: OwnerConnectionOptions) => Promise<OwnerConnection>;
  readProgramFile?: (filePath: string) => Promise<Uint8Array>;
  writeOutput?: (targetPath: string, content: string) => Promise<void>;
  taskFetch?: typeof fetch;
  taskRequestTimeoutMs?: number;
}

interface GlobalOptions {
  json: boolean;
  help: boolean;
  dataDir?: string;
  rest: string[];
}

interface ExportOptions {
  program?: string;
  output?: string;
}

interface CommandOutcome {
  exitCode: number;
  command: string;
  result: unknown;
  errors: CliError[];
  humanStdout?: string;
  rawStdout?: string;
}

type CommandFailure = Pick<CommandOutcome, 'exitCode' | 'errors'>;

const USAGE = `ophinion — local Ophinion client

Usage:
  ophinion program lint <file>
  ophinion program check <file>
  ophinion program apply <file>
  ophinion program export [--program <id>] [--output <file>]
  ophinion graph show
  ophinion daemon status
  ophinion --help | -h

Global options:
  --data-dir <path>   Data directory (also --data-dir=<path> or OPHINION_DATA_DIR)
  --json              Emit exactly one JSON envelope on stdout

Exit statuses:
  0 success, 1 invalid usage/document, 2 daemon refusal/conflict,
  3 unavailable/unauthorized, 4 unexpected protocol/internal failure
`;

function boundMessage(message: string): string {
  const singleLine = message.replace(/\s+/g, ' ').trim();
  if (singleLine.length === 0) return 'Operation failed';
  if (singleLine.length <= MESSAGE_MAX_LENGTH) return singleLine;
  return `${singleLine.slice(0, MESSAGE_MAX_LENGTH - 3)}...`;
}

function cliError(code: string, message: string, extra: Partial<CliError> = {}): CliError {
  return {
    code,
    message: boundMessage(message),
    ...(extra.path !== undefined ? { path: extra.path } : {}),
    ...(extra.conceptId !== undefined ? { conceptId: extra.conceptId } : {}),
  };
}

function diagnosticError(diagnostic: ProgramDiagnostic): CliError {
  return cliError(diagnostic.code, diagnostic.message, {
    path: diagnostic.path,
    ...(diagnostic.conceptId !== undefined ? { conceptId: diagnostic.conceptId } : {}),
  });
}

function invalidUsage(message: string): CommandFailure {
  return { exitCode: CLI_EXIT_CODES.invalid, errors: [cliError('cli.invalid_usage', message)] };
}

type LongOptionRead =
  | { matched: false }
  | { matched: true; ok: true; value: string; nextIndex: number }
  | { matched: true; ok: false };

function readLongOption(args: readonly string[], index: number, name: string): LongOptionRead {
  const argument = args[index];
  if (argument === undefined) return { matched: false };
  const prefix = `--${name}=`;
  if (argument === `--${name}`) {
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--') || value.trim().length === 0) {
      return { matched: true, ok: false };
    }
    return { matched: true, ok: true, value, nextIndex: index + 2 };
  }
  if (argument.startsWith(prefix)) {
    const value = argument.slice(prefix.length);
    if (value.trim().length === 0) return { matched: true, ok: false };
    return { matched: true, ok: true, value, nextIndex: index + 1 };
  }
  return { matched: false };
}

function parseGlobalOptions(
  argv: readonly string[],
): { ok: true; options: GlobalOptions } | { ok: false; failure: CommandFailure } {
  const rest: string[] = [];
  let json = false;
  let help = false;
  let dataDir: string | undefined;
  for (let index = 0; index < argv.length;) {
    const argument = argv[index] ?? '';
    const dataDirOption = readLongOption(argv, index, 'data-dir');
    if (dataDirOption.matched) {
      if (!dataDirOption.ok)
        return { ok: false, failure: invalidUsage('Missing value for --data-dir') };
      dataDir = dataDirOption.value;
      index = dataDirOption.nextIndex;
      continue;
    }
    if (argument === '--json') json = true;
    else if (argument === '--help' || argument === '-h') help = true;
    else rest.push(argument);
    index += 1;
  }
  return {
    ok: true,
    options: {
      json,
      help,
      ...(dataDir !== undefined ? { dataDir } : {}),
      rest,
    },
  };
}

function parseExportOptions(
  args: readonly string[],
): { ok: true; options: ExportOptions } | { ok: false; failure: CommandFailure } {
  let program: string | undefined;
  let output: string | undefined;
  for (let index = 0; index < args.length;) {
    const programOption = readLongOption(args, index, 'program');
    if (programOption.matched) {
      if (!programOption.ok)
        return { ok: false, failure: invalidUsage('Missing value for --program') };
      program = programOption.value.trim();
      index = programOption.nextIndex;
      continue;
    }
    const outputOption = readLongOption(args, index, 'output');
    if (outputOption.matched) {
      if (!outputOption.ok)
        return { ok: false, failure: invalidUsage('Missing value for --output') };
      output = outputOption.value;
      index = outputOption.nextIndex;
      continue;
    }
    return {
      ok: false,
      failure: invalidUsage(`Unknown export argument: ${args[index] ?? ''}`),
    };
  }
  if (
    program !== undefined &&
    (!PROGRAM_ID_PATTERN.test(program) || program.length > PROGRAM_ID_MAX_LENGTH)
  ) {
    return {
      ok: false,
      failure: {
        exitCode: CLI_EXIT_CODES.invalid,
        errors: [
          cliError(
            'program.invalid_program_id',
            'Program identifier must match ^[a-z][a-z0-9-]{0,63}$',
          ),
        ],
      },
    };
  }
  return {
    ok: true,
    options: {
      ...(program !== undefined ? { program } : {}),
      ...(output !== undefined ? { output } : {}),
    },
  };
}

function singleFileArgument(
  args: readonly string[],
  command: string,
): { ok: true; file: string } | { ok: false; failure: CommandFailure } {
  if (args.length === 0) {
    return { ok: false, failure: invalidUsage(`${command} requires a program file`) };
  }
  const extra = args.find((argument, index) => index > 0 || argument.startsWith('-'));
  if (extra !== undefined) {
    if (args.length > 1)
      return { ok: false, failure: invalidUsage(`${command} accepts exactly one file`) };
    return { ok: false, failure: invalidUsage(`Unknown option for ${command}: ${extra}`) };
  }
  const file = args[0];
  if (file === undefined)
    return { ok: false, failure: invalidUsage(`${command} requires a program file`) };
  return { ok: true, file };
}

function validationFailure(
  command: string,
  diagnostics: readonly ProgramDiagnostic[],
): CommandOutcome {
  return {
    exitCode: CLI_EXIT_CODES.invalid,
    command,
    result: null,
    errors: diagnostics.map(diagnosticError),
  };
}

function taskModeEnabled(runIo: CliIo): boolean {
  return hasTaskModeEnv(runIo.env ?? process.env);
}

function taskRedact(text: string, env: NodeJS.ProcessEnv): string {
  const rawToken = env[PROGRAM_TASK_TOKEN_ENV];
  if (typeof rawToken !== 'string') return text;
  const token = rawToken.trim();
  if (token.length === 0) return text;
  return text.split(token).join('[redacted]');
}

function taskProtocolFailure(message: string): CommandFailure {
  return {
    exitCode: CLI_EXIT_CODES.internal,
    errors: [cliError('task.protocol_error', message)],
  };
}

function mapTaskTransportError(error: TaskTransportError): CommandFailure {
  switch (error.kind) {
    case 'configuration':
    case 'unavailable':
      return {
        exitCode: CLI_EXIT_CODES.unavailable,
        errors: [cliError('task.unavailable', error.message)],
      };
    case 'unauthorized':
      return {
        exitCode: CLI_EXIT_CODES.unavailable,
        errors: [cliError('task.unauthorized', error.message)],
      };
    case 'permission_denied':
      return {
        exitCode: CLI_EXIT_CODES.unavailable,
        errors: [cliError('task.permission_denied', error.message)],
      };
    case 'protocol':
      return {
        exitCode: CLI_EXIT_CODES.internal,
        errors: [cliError('task.protocol_error', error.message)],
      };
    case 'internal':
      return {
        exitCode: CLI_EXIT_CODES.internal,
        errors: [cliError('task.internal_error', error.message)],
      };
    case 'refused': {
      const rawCode = error.domainCode ?? error.toolCode ?? 'refused';
      const code =
        error.domainCode !== undefined || rawCode.includes('.') ? rawCode : `task.${rawCode}`;
      return {
        exitCode: CLI_EXIT_CODES.refused,
        errors: [cliError(code, error.message)],
      };
    }
  }
}

function isTaskSummary(value: unknown): value is ProgramDiff['summary'] {
  if (!isRecord(value)) return false;
  return (
    typeof value['created'] === 'number' &&
    Number.isSafeInteger(value['created']) &&
    typeof value['updated'] === 'number' &&
    Number.isSafeInteger(value['updated']) &&
    typeof value['unchanged'] === 'number' &&
    Number.isSafeInteger(value['unchanged']) &&
    typeof value['prerequisitesChanged'] === 'number' &&
    Number.isSafeInteger(value['prerequisitesChanged'])
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseTaskDiff(value: unknown): ProgramDiff | null {
  if (!isRecord(value)) return null;
  const rawConcepts = value['concepts'];
  const summary = value['summary'];
  if (!Array.isArray(rawConcepts) || !isTaskSummary(summary)) return null;
  const concepts: ProgramDiff['concepts'] = [];
  for (const raw of rawConcepts) {
    if (!isRecord(raw) || typeof raw['id'] !== 'string') return null;
    const status = raw['status'];
    if (status !== 'created' && status !== 'updated' && status !== 'unchanged') return null;
    if (!isRecord(raw['fields'])) return null;
    const prerequisites = raw['prerequisites'];
    if (
      !isRecord(prerequisites) ||
      !isStringArray(prerequisites['added']) ||
      !isStringArray(prerequisites['removed'])
    ) {
      return null;
    }
    concepts.push(raw as unknown as ProgramDiff['concepts'][number]);
  }
  const idsFor = (key: string, status: ProgramDiff['concepts'][number]['status']): string[] =>
    isStringArray(value[key])
      ? value[key]
      : concepts.filter((concept) => concept.status === status).map((concept) => concept.id);
  return {
    concepts,
    created: idsFor('created', 'created'),
    updated: idsFor('updated', 'updated'),
    unchanged: idsFor('unchanged', 'unchanged'),
    prerequisitesChanged: isStringArray(value['prerequisitesChanged'])
      ? value['prerequisitesChanged']
      : concepts
          .filter(
            (concept) =>
              concept.prerequisites.added.length > 0 || concept.prerequisites.removed.length > 0,
          )
          .map((concept) => concept.id),
    summary,
  };
}

function mapTaskDiagnostics(value: unknown, env: NodeJS.ProcessEnv): CliError[] | null {
  if (!Array.isArray(value)) return null;
  const errors: CliError[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const code = entry['code'];
    const message = entry['message'];
    const path = entry['path'];
    const conceptId = entry['conceptId'];
    if (
      typeof code !== 'string' ||
      code.length === 0 ||
      typeof message !== 'string' ||
      typeof path !== 'string'
    ) {
      return null;
    }
    if (conceptId !== undefined && typeof conceptId !== 'string') return null;
    errors.push(
      cliError(code, taskRedact(message, env), {
        path,
        ...(conceptId !== undefined ? { conceptId } : {}),
      }),
    );
  }
  return errors.length > 0 ? errors : null;
}

function mapTaskErrorPayload(
  error: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): CommandFailure {
  const rawCode = error['code'];
  const rawMessage = error['message'];
  const rawDomainCode = error['domainCode'];
  const code =
    typeof rawCode === 'string' && rawCode.trim().length > 0 ? rawCode.trim() : 'internal';
  const message =
    typeof rawMessage === 'string' && rawMessage.trim().length > 0
      ? taskRedact(rawMessage, env)
      : 'Task tool call failed';
  const domainCode =
    typeof rawDomainCode === 'string' && rawDomainCode.trim().length > 0
      ? rawDomainCode.trim()
      : undefined;
  return mapTaskTransportError(createTaskToolFailure(code, message, domainCode));
}

type TaskOperationResult =
  { ok: true; record: Record<string, unknown> } | { ok: false; failure: CommandFailure };

async function callTaskOperation(
  tool: ProgramAuthoringToolName,
  args: Record<string, unknown>,
  runIo: CliIo,
): Promise<TaskOperationResult> {
  const env = runIo.env ?? process.env;
  let response;
  try {
    response = await callTaskTool(PROGRAM_AUTHORING_TOOLS[tool].wire, args, {
      env,
      ...(runIo.taskFetch !== undefined ? { fetchImpl: runIo.taskFetch } : {}),
      ...(runIo.taskRequestTimeoutMs !== undefined
        ? { timeoutMs: runIo.taskRequestTimeoutMs }
        : {}),
    });
  } catch (error) {
    if (error instanceof TaskTransportError) {
      return { ok: false, failure: mapTaskTransportError(error) };
    }
    return {
      ok: false,
      failure: {
        exitCode: CLI_EXIT_CODES.internal,
        errors: [cliError('task.internal_error', 'Unexpected task failure')],
      },
    };
  }
  const record = response.result;
  if (record['ok'] === true) {
    if (response.isError) {
      return {
        ok: false,
        failure: taskProtocolFailure('Task tool reported an error status for a success result'),
      };
    }
    return { ok: true, record };
  }
  if (record['ok'] !== false) {
    return { ok: false, failure: taskProtocolFailure('Task tool returned a malformed result') };
  }
  if (record['diagnostics'] !== undefined) {
    const errors = mapTaskDiagnostics(record['diagnostics'], env);
    if (errors === null) {
      return {
        ok: false,
        failure: taskProtocolFailure('Task tool returned malformed diagnostics'),
      };
    }
    return { ok: false, failure: { exitCode: CLI_EXIT_CODES.invalid, errors } };
  }
  const toolError = record['error'];
  if (isRecord(toolError)) {
    return { ok: false, failure: mapTaskErrorPayload(toolError, env) };
  }
  return {
    ok: false,
    failure: taskProtocolFailure('Task tool returned a malformed failure result'),
  };
}

function unavailableContext(dataDir: string, endpoint: string): string {
  return `data directory: ${dataDir}; endpoint: ${endpoint}`;
}

async function resolveUnavailableEndpoint(
  dataDir: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  try {
    const resolved = await resolveOwnerEndpoint(dataDir, { env });
    return `${resolved.endpoint.kind}:${resolved.endpoint.path}`;
  } catch {
    const override = env['OPHINION_DAEMON_ENDPOINT']?.trim();
    if (override !== undefined && override.length > 0) return override;
    return join(dataDir, 'runtime', 'instance.json');
  }
}

async function mapTransportError(
  error: unknown,
  context: { dataDir?: string; endpoint?: OwnerRuntimeEndpoint; env: NodeJS.ProcessEnv },
): Promise<CommandFailure> {
  if (error instanceof OwnerTransportError) {
    if (error.code === 'invalid_request') {
      return {
        exitCode: CLI_EXIT_CODES.invalid,
        errors: [cliError('cli.invalid_usage', error.message)],
      };
    }
    if (error.code === 'unauthorized') {
      return {
        exitCode: CLI_EXIT_CODES.unavailable,
        errors: [cliError('daemon.unauthorized', error.message)],
      };
    }
    let message = error.message;
    if (context.dataDir !== undefined) {
      const endpoint =
        context.endpoint !== undefined
          ? `${context.endpoint.kind}:${context.endpoint.path}`
          : await resolveUnavailableEndpoint(context.dataDir, context.env);
      message = `${error.message} (${unavailableContext(context.dataDir, endpoint)})`;
    }
    return {
      exitCode: CLI_EXIT_CODES.unavailable,
      errors: [cliError('daemon.unavailable', message)],
    };
  }
  if (error instanceof SyncRpcError) {
    return mapSyncErrorEnvelope(error.envelope, context);
  }
  return {
    exitCode: CLI_EXIT_CODES.internal,
    errors: [cliError('cli.internal_error', 'Unexpected CLI failure')],
  };
}

function syncExitCode(code: string): number {
  if (code === 'unauthorized' || code === 'unavailable' || code === 'timeout') {
    return CLI_EXIT_CODES.unavailable;
  }
  if (code === 'internal' || code === 'unsupported') return CLI_EXIT_CODES.internal;
  return CLI_EXIT_CODES.refused;
}

async function withUnavailableContext(
  message: string,
  context: { dataDir?: string; endpoint?: OwnerRuntimeEndpoint; env: NodeJS.ProcessEnv },
): Promise<string> {
  if (context.dataDir === undefined) return message;
  const endpoint =
    context.endpoint !== undefined
      ? `${context.endpoint.kind}:${context.endpoint.path}`
      : await resolveUnavailableEndpoint(context.dataDir, context.env);
  return `${message} (${unavailableContext(context.dataDir, endpoint)})`;
}

async function mapSyncErrorEnvelope(
  envelope: { code: string; message: string; domainCode?: string },
  context: { dataDir?: string; endpoint?: OwnerRuntimeEndpoint; env: NodeJS.ProcessEnv },
): Promise<CommandFailure> {
  const exitCode = syncExitCode(envelope.code);
  if (exitCode === CLI_EXIT_CODES.unavailable) {
    const unauthorized = envelope.code === 'unauthorized';
    const message = unauthorized
      ? envelope.message
      : await withUnavailableContext(envelope.message, context);
    return {
      exitCode,
      errors: [cliError(unauthorized ? 'daemon.unauthorized' : 'daemon.unavailable', message)],
    };
  }
  const code = envelope.domainCode ?? `daemon.${envelope.code}`;
  return {
    exitCode,
    errors: [cliError(code, envelope.message)],
  };
}

async function loadDocument(
  file: string,
  runIo: CliIo,
): Promise<{ ok: true; document: ProgramDocument } | { ok: false; failure: CommandFailure }> {
  let bytes: Uint8Array;
  try {
    bytes = await (runIo.readProgramFile ?? readProgramFile)(file);
  } catch {
    return {
      ok: false,
      failure: {
        exitCode: CLI_EXIT_CODES.invalid,
        errors: [cliError('program.read_failed', 'Could not read program document')],
      },
    };
  }
  const validation = parseProgramDocument(bytes);
  if (!validation.ok) {
    return {
      ok: false,
      failure: {
        exitCode: CLI_EXIT_CODES.invalid,
        errors: validation.errors.map(diagnosticError),
      },
    };
  }
  return { ok: true, document: validation.document };
}

interface ConnectionScope {
  connection: OwnerConnection;
  dataDir: string;
  endpoint: OwnerRuntimeEndpoint;
  env: NodeJS.ProcessEnv;
}

async function withConnection<T>(
  globals: GlobalOptions,
  runIo: CliIo,
  action: (
    scope: ConnectionScope,
  ) => Promise<{ ok: true; value: T } | { ok: false; failure: CommandFailure }>,
): Promise<
  { ok: true; value: T; scope: ConnectionScope } | { ok: false; failure: CommandFailure }
> {
  const env = runIo.env ?? process.env;
  let dataDir: string;
  try {
    dataDir = resolveOwnerDataDir({
      ...(globals.dataDir !== undefined ? { dataDir: globals.dataDir } : {}),
      env,
    });
  } catch (error) {
    return { ok: false, failure: await mapTransportError(error, { env }) };
  }
  let connection: OwnerConnection;
  try {
    connection = await (runIo.createConnection ?? createOwnerConnection)({
      dataDir,
      env,
    });
  } catch (error) {
    return { ok: false, failure: await mapTransportError(error, { dataDir, env }) };
  }
  const scope: ConnectionScope = {
    connection,
    dataDir,
    endpoint: connection.endpoint,
    env,
  };
  try {
    const outcome = await action(scope);
    if (!outcome.ok) return outcome;
    return { ok: true, value: outcome.value, scope };
  } catch (error) {
    return {
      ok: false,
      failure: await mapTransportError(error, {
        dataDir: scope.dataDir,
        endpoint: scope.endpoint,
        env,
      }),
    };
  } finally {
    connection.dispose();
  }
}

function summaryLine(summary: ProgramDiff['summary']): string {
  const prerequisiteLabel =
    summary.prerequisitesChanged === 1 ? 'prerequisite change' : 'prerequisite changes';
  return `${summary.created} created, ${summary.updated} updated, ${summary.unchanged} unchanged, ${summary.prerequisitesChanged} ${prerequisiteLabel}`;
}

function updatedConceptLine(concept: ProgramDiff['concepts'][number]): string {
  const fields = Object.keys(concept.fields).sort();
  const parts: string[] = [];
  if (fields.length > 0) parts.push(`fields: ${fields.join(', ')}`);
  if (concept.prerequisites.added.length > 0 || concept.prerequisites.removed.length > 0) {
    const added =
      concept.prerequisites.added.length > 0 ? `+${concept.prerequisites.added.join(',+')}` : '';
    const removed =
      concept.prerequisites.removed.length > 0
        ? `-${concept.prerequisites.removed.join(',-')}`
        : '';
    const change = [added, removed].filter((part) => part.length > 0).join(' ');
    parts.push(`prerequisites: ${change}`);
  }
  const suffix = parts.length > 0 ? ` (${parts.join('; ')})` : '';
  return `  updated ${concept.id}${suffix}`;
}

function humanDiffLines(program: string, diff: ProgramDiff): string {
  const lines = [`Program ${program}: ${summaryLine(diff.summary)}`];
  for (const concept of diff.concepts) {
    if (concept.status === 'created') lines.push(`  created ${concept.id}`);
    else if (concept.status === 'unchanged') lines.push(`  unchanged ${concept.id}`);
    else lines.push(updatedConceptLine(concept));
  }
  return `${lines.join('\n')}\n`;
}

function compareConceptIds(left: LearningConceptView, right: LearningConceptView): number {
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function humanGraphLines(concepts: readonly LearningConceptView[]): string {
  const lines = [`Graph: ${concepts.length} ${concepts.length === 1 ? 'concept' : 'concepts'}`];
  for (const concept of concepts) {
    const prerequisites =
      concept.prerequisites.length > 0 ? concept.prerequisites.join(', ') : 'none';
    lines.push(
      `${concept.id} | ${concept.title} | ${concept.topic} | prerequisites: ${prerequisites}`,
    );
  }
  return `${lines.join('\n')}\n`;
}

async function runLint(rest: readonly string[], runIo: CliIo): Promise<CommandOutcome> {
  const command = 'program lint';
  const parsed = singleFileArgument(rest, command);
  if (!parsed.ok) return { ...parsed.failure, command, result: null };
  const loaded = await loadDocument(parsed.file, runIo);
  if (!loaded.ok) return { ...loaded.failure, command, result: null };
  return {
    exitCode: CLI_EXIT_CODES.success,
    command,
    result: {
      valid: true,
      program: loaded.document.program,
      conceptCount: loaded.document.concepts.length,
    },
    errors: [],
    humanStdout: `Program ${loaded.document.program} is valid (${loaded.document.concepts.length} concepts)\n`,
  };
}

async function runCheck(
  rest: readonly string[],
  globals: GlobalOptions,
  runIo: CliIo,
): Promise<CommandOutcome> {
  const command = 'program check';
  const parsed = singleFileArgument(rest, command);
  if (!parsed.ok) return { ...parsed.failure, command, result: null };
  const loaded = await loadDocument(parsed.file, runIo);
  if (!loaded.ok) return { ...loaded.failure, command, result: null };
  let diff: ProgramDiff;
  if (taskModeEnabled(runIo)) {
    const called = await callTaskOperation('check', { document: loaded.document }, runIo);
    if (!called.ok) return { ...called.failure, command, result: null };
    const parsedDiff = parseTaskDiff(called.record['diff']);
    if (parsedDiff === null) {
      return {
        ...taskProtocolFailure('Task check returned a malformed diff'),
        command,
        result: null,
      };
    }
    diff = parsedDiff;
  } else {
    const connected = await withConnection(globals, runIo, async (scope) => {
      const outcome = await scope.connection.operations.check(loaded.document);
      if (!outcome.ok) {
        return { ok: false, failure: validationFailure(command, outcome.diagnostics) };
      }
      return { ok: true, value: outcome.diff };
    });
    if (!connected.ok) return { ...connected.failure, command, result: null };
    diff = connected.value;
  }
  return {
    exitCode: CLI_EXIT_CODES.success,
    command,
    result: {
      program: loaded.document.program,
      summary: diff.summary,
      diff,
    },
    errors: [],
    humanStdout: humanDiffLines(loaded.document.program, diff),
  };
}

interface AppliedTransaction {
  status: 'accepted';
  syncId: number | null;
  transactionId?: number;
}

interface AppliedProgram {
  diff: ProgramDiff;
  summary: ProgramDiff['summary'];
  transaction: AppliedTransaction;
}

type AppliedProgramResult =
  { ok: true; value: AppliedProgram } | { ok: false; failure: CommandFailure };

async function applyTaskProgram(
  document: ProgramDocument,
  runIo: CliIo,
): Promise<AppliedProgramResult> {
  const called = await callTaskOperation('apply', { document }, runIo);
  if (!called.ok) return { ok: false, failure: called.failure };
  const record = called.record;
  const diff = parseTaskDiff(record['diff']);
  if (diff === null) {
    return { ok: false, failure: taskProtocolFailure('Task apply returned a malformed diff') };
  }
  const rawSummary = record['summary'];
  if (rawSummary !== undefined && !isTaskSummary(rawSummary)) {
    return { ok: false, failure: taskProtocolFailure('Task apply returned a malformed summary') };
  }
  const summary = isTaskSummary(rawSummary) ? rawSummary : diff.summary;
  const transaction = record['transaction'];
  if (
    !isRecord(transaction) ||
    transaction['status'] !== 'accepted' ||
    typeof transaction['syncId'] !== 'number' ||
    !Number.isSafeInteger(transaction['syncId'])
  ) {
    return {
      ok: false,
      failure: taskProtocolFailure('Task apply returned a malformed transaction'),
    };
  }
  const rawTransactionId = transaction['transactionId'];
  return {
    ok: true,
    value: {
      diff,
      summary,
      transaction: {
        status: 'accepted',
        syncId: transaction['syncId'],
        ...(typeof rawTransactionId === 'number' && Number.isSafeInteger(rawTransactionId)
          ? { transactionId: rawTransactionId }
          : {}),
      },
    },
  };
}

async function applyOwnerProgram(
  document: ProgramDocument,
  globals: GlobalOptions,
  runIo: CliIo,
  command: string,
): Promise<AppliedProgramResult> {
  const connected = await withConnection(globals, runIo, async (scope) => {
    const outcome = await scope.connection.operations.apply(document);
    if (!outcome.ok) {
      return { ok: false, failure: validationFailure(command, outcome.diagnostics) };
    }
    if (outcome.transaction.status === 'accepted') {
      return {
        ok: true,
        value: {
          diff: outcome.diff,
          summary: outcome.summary,
          transaction: {
            status: 'accepted' as const,
            transactionId: outcome.transaction.transactionId,
            syncId: outcome.transaction.syncId,
          },
        },
      };
    }
    if (outcome.transaction.status === 'unknown') {
      const envelope =
        outcome.transaction.error ??
        ({
          code: 'unavailable',
          message: 'Daemon transaction outcome is unknown',
        } as const);
      const failure = await mapSyncErrorEnvelope(envelope, {
        dataDir: scope.dataDir,
        endpoint: scope.endpoint,
        env: scope.env,
      });
      const refused = failure.exitCode === CLI_EXIT_CODES.refused;
      return {
        ok: false,
        failure: {
          exitCode: refused ? CLI_EXIT_CODES.unavailable : failure.exitCode,
          errors: refused ? [cliError('daemon.outcome_unknown', envelope.message)] : failure.errors,
        },
      };
    }
    const envelope = outcome.transaction.error;
    if (envelope === null) {
      return {
        ok: false,
        failure: {
          exitCode: CLI_EXIT_CODES.internal,
          errors: [cliError('cli.internal_error', 'Unexpected CLI failure')],
        },
      };
    }
    const failure = await mapSyncErrorEnvelope(envelope, {
      dataDir: scope.dataDir,
      endpoint: scope.endpoint,
      env: scope.env,
    });
    return { ok: false, failure };
  });
  if (!connected.ok) return { ok: false, failure: connected.failure };
  return { ok: true, value: connected.value };
}

function applyOutcomeLine(
  program: string,
  summary: ProgramDiff['summary'],
  transaction: AppliedTransaction,
): string {
  const unchanged = summary.created === 0 && summary.updated === 0;
  if (unchanged) {
    const receipt =
      transaction.transactionId !== undefined
        ? `transaction ${transaction.transactionId} at sync ${transaction.syncId}`
        : `at sync ${transaction.syncId}`;
    return `Program ${program} unchanged (${summaryLine(summary)}); applied ${receipt}`;
  }
  const receipt =
    transaction.transactionId !== undefined
      ? `transaction ${transaction.transactionId}, sync ${transaction.syncId}`
      : `sync ${transaction.syncId}`;
  return `Program ${program} applied: ${summaryLine(summary)} (${receipt})`;
}

async function runApply(
  rest: readonly string[],
  globals: GlobalOptions,
  runIo: CliIo,
): Promise<CommandOutcome> {
  const command = 'program apply';
  const parsed = singleFileArgument(rest, command);
  if (!parsed.ok) return { ...parsed.failure, command, result: null };
  const loaded = await loadDocument(parsed.file, runIo);
  if (!loaded.ok) return { ...loaded.failure, command, result: null };
  const applied = taskModeEnabled(runIo)
    ? await applyTaskProgram(loaded.document, runIo)
    : await applyOwnerProgram(loaded.document, globals, runIo, command);
  if (!applied.ok) return { ...applied.failure, command, result: null };
  const { diff, summary, transaction } = applied.value;
  const unchanged = summary.created === 0 && summary.updated === 0;
  const outcomeLine = applyOutcomeLine(loaded.document.program, summary, transaction);
  return {
    exitCode: CLI_EXIT_CODES.success,
    command,
    result: {
      program: loaded.document.program,
      summary,
      unchanged,
      diff,
      transaction: {
        status: transaction.status,
        ...(transaction.transactionId !== undefined
          ? { transactionId: transaction.transactionId }
          : {}),
        syncId: transaction.syncId,
      },
    },
    errors: [],
    humanStdout: `${outcomeLine}\n`,
  };
}

async function runExport(
  args: readonly string[],
  globals: GlobalOptions,
  runIo: CliIo,
): Promise<CommandOutcome> {
  const command = 'program export';
  const parsed = parseExportOptions(args);
  if (!parsed.ok) return { ...parsed.failure, command, result: null };
  const exportOptions = parsed.options;
  let document: ProgramDocument;
  if (taskModeEnabled(runIo)) {
    const called = await callTaskOperation(
      'export',
      exportOptions.program !== undefined ? { program: exportOptions.program } : {},
      runIo,
    );
    if (!called.ok) return { ...called.failure, command, result: null };
    const validated = validateProgramDocument(called.record['document']);
    if (!validated.ok) {
      return {
        ...taskProtocolFailure('Task export returned an invalid program document'),
        command,
        result: null,
      };
    }
    document = validated.document;
  } else {
    const connected = await withConnection(globals, runIo, async (scope) => {
      const document = await scope.connection.operations.exportGraph(
        exportOptions.program !== undefined ? { program: exportOptions.program } : {},
      );
      return { ok: true, value: document };
    });
    if (!connected.ok) return { ...connected.failure, command, result: null };
    document = connected.value;
  }
  const serialized = serializeProgramDocument(document);
  if (exportOptions.output !== undefined) {
    try {
      await (runIo.writeOutput ?? writeFileAtomic)(exportOptions.output, serialized);
    } catch {
      return {
        exitCode: CLI_EXIT_CODES.internal,
        command,
        result: null,
        errors: [cliError('cli.output_failed', 'Could not write program document output')],
      };
    }
    return {
      exitCode: CLI_EXIT_CODES.success,
      command,
      result: {
        program: document.program,
        conceptCount: document.concepts.length,
        written: true,
        document,
      },
      errors: [],
      humanStdout: `Wrote program ${document.program} (${document.concepts.length} concepts)\n`,
    };
  }
  return {
    exitCode: CLI_EXIT_CODES.success,
    command,
    result: {
      program: document.program,
      conceptCount: document.concepts.length,
      written: false,
      document,
    },
    errors: [],
    rawStdout: serialized,
  };
}

function parseTaskGraphConcepts(record: Record<string, unknown>): LearningConceptView[] | null {
  const rawConcepts = record['concepts'];
  if (!Array.isArray(rawConcepts)) return null;
  const concepts: LearningConceptView[] = [];
  for (const raw of rawConcepts) {
    if (
      !isRecord(raw) ||
      typeof raw['id'] !== 'string' ||
      typeof raw['title'] !== 'string' ||
      typeof raw['topic'] !== 'string' ||
      !isStringArray(raw['prerequisites'])
    ) {
      return null;
    }
    concepts.push(raw as unknown as LearningConceptView);
  }
  const count = record['count'];
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count !== concepts.length) {
    return null;
  }
  return concepts;
}

async function runGraphShow(
  args: readonly string[],
  globals: GlobalOptions,
  runIo: CliIo,
): Promise<CommandOutcome> {
  const command = 'graph show';
  if (args.length > 0)
    return { ...invalidUsage('graph show accepts no arguments'), command, result: null };
  let concepts: LearningConceptView[];
  if (taskModeEnabled(runIo)) {
    const called = await callTaskOperation('graph', {}, runIo);
    if (!called.ok) return { ...called.failure, command, result: null };
    const parsedConcepts = parseTaskGraphConcepts(called.record);
    if (parsedConcepts === null) {
      return {
        ...taskProtocolFailure('Task graph returned a malformed result'),
        command,
        result: null,
      };
    }
    concepts = [...parsedConcepts].sort(compareConceptIds);
  } else {
    const connected = await withConnection(globals, runIo, async (scope) => {
      const concepts = await scope.connection.operations.readGraph();
      const sorted = [...concepts].sort(compareConceptIds);
      return { ok: true, value: sorted };
    });
    if (!connected.ok) return { ...connected.failure, command, result: null };
    concepts = connected.value;
  }
  return {
    exitCode: CLI_EXIT_CODES.success,
    command,
    result: { count: concepts.length, concepts },
    errors: [],
    humanStdout: humanGraphLines(concepts),
  };
}

async function runDaemonStatus(
  args: readonly string[],
  globals: GlobalOptions,
  runIo: CliIo,
): Promise<CommandOutcome> {
  const command = 'daemon status';
  const env = runIo.env ?? process.env;
  if (hasTaskModeEnv(env)) {
    return {
      exitCode: CLI_EXIT_CODES.unavailable,
      command,
      result: null,
      errors: [
        cliError('task.owner_only', 'daemon status is owner-only and unavailable in task mode'),
      ],
    };
  }
  if (args.length > 0)
    return { ...invalidUsage('daemon status accepts no arguments'), command, result: null };
  let dataDir: string;
  try {
    dataDir = resolveOwnerDataDir({
      ...(globals.dataDir !== undefined ? { dataDir: globals.dataDir } : {}),
      env,
    });
  } catch (error) {
    const failure = await mapTransportError(error, { env });
    return { ...failure, command, result: null };
  }
  let connection: OwnerConnection;
  try {
    connection = await (runIo.createConnection ?? createOwnerConnection)({
      dataDir,
      env,
    });
  } catch (error) {
    const failure = await mapTransportError(error, { dataDir, env });
    return { ...failure, command, result: null };
  }
  try {
    const handshake = {
      status: connection.host.status,
      daemonId: connection.host.daemonId,
    };
    const result = {
      dataDir: connection.dataDir,
      endpoint: {
        kind: connection.endpoint.kind,
        path: connection.endpoint.path,
      },
      connected: true,
      handshake,
      instance: connection.instance ?? null,
    };
    const serverVersion = connection.instance?.serverVersion;
    const protocolVersion = connection.instance?.protocolVersion;
    const details = [
      `data directory ${connection.dataDir}`,
      `endpoint ${connection.endpoint.kind}:${connection.endpoint.path}`,
      ...(serverVersion !== undefined ? [`server ${serverVersion}`] : []),
      ...(protocolVersion !== undefined ? [`protocol ${protocolVersion}`] : []),
      ...(connection.instance !== undefined ? [`pid ${connection.instance.pid}`] : []),
    ];
    return {
      exitCode: CLI_EXIT_CODES.success,
      command,
      result,
      errors: [],
      humanStdout: `Daemon connected (${details.join(', ')})\n`,
    };
  } finally {
    connection.dispose();
  }
}

function formatHumanError(error: CliError): string {
  const location = error.path !== undefined ? ` [${error.path}]` : '';
  const concept = error.conceptId !== undefined ? ` (concept ${error.conceptId})` : '';
  return `${error.code}: ${error.message}${location}${concept}\n`;
}

export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const parsedGlobals = parseGlobalOptions(argv);
  const json = parsedGlobals.ok ? parsedGlobals.options.json : argv.includes('--json');
  const emit = (outcome: CommandOutcome): number => {
    if (json) {
      stdout(
        `${JSON.stringify({
          ok: outcome.exitCode === CLI_EXIT_CODES.success,
          command: outcome.command,
          result: outcome.result,
          errors: outcome.errors,
        })}\n`,
      );
    } else if (outcome.exitCode === CLI_EXIT_CODES.success) {
      if (outcome.rawStdout !== undefined) stdout(outcome.rawStdout);
      else if (outcome.humanStdout !== undefined) stdout(outcome.humanStdout);
    } else {
      if (outcome.errors.length === 0) stderr('cli.internal_error: Unexpected CLI failure\n');
      else stderr(outcome.errors.map(formatHumanError).join(''));
    }
    return outcome.exitCode;
  };

  if (!parsedGlobals.ok) {
    return emit({ ...parsedGlobals.failure, command: 'ophinion', result: null });
  }
  const globals = parsedGlobals.options;
  if (globals.help) {
    const result = { usage: USAGE };
    return emit({
      exitCode: CLI_EXIT_CODES.success,
      command: 'help',
      result,
      errors: [],
      humanStdout: USAGE,
    });
  }
  if (globals.rest.length === 0) {
    const failure = invalidUsage("Missing command; run 'ophinion --help'");
    return emit({ ...failure, command: 'ophinion', result: null });
  }
  const [first, second, ...tail] = globals.rest;
  if (
    first === 'program' &&
    (second === 'lint' || second === 'check' || second === 'apply' || second === 'export')
  ) {
    let outcome: CommandOutcome;
    if (second === 'lint') outcome = await runLint(tail, io);
    else if (second === 'check') outcome = await runCheck(tail, globals, io);
    else if (second === 'apply') outcome = await runApply(tail, globals, io);
    else outcome = await runExport(tail, globals, io);
    return emit(outcome);
  }
  if (first === 'graph' && second === 'show') {
    return emit(await runGraphShow(tail, globals, io));
  }
  if (first === 'daemon' && second === 'status') {
    return emit(await runDaemonStatus(tail, globals, io));
  }
  const failure = invalidUsage(
    `Unknown command: ${[first, second].filter((part) => part !== undefined).join(' ')}`,
  );
  return emit({ ...failure, command: 'ophinion', result: null });
}
