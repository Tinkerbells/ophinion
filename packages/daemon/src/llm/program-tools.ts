// Core-owned program authoring tools. They expose the shared program document validator, graph
// diff and export over the task tool catalog so managed tasks reuse the daemon's learning apply
// transaction and existing grant, permission, timeout and audit boundaries.

import {
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  buildProgramDocument,
  diffProgramAgainstGraph,
  validateProgramDocument,
  type ProgramGraphConcept,
} from '@ophinion/program';
import type { JsonObject, JsonSchema, JsonValue } from '@ophinion/protocol/llm';
import { isRecord } from './grants.js';
import type { ToolRegistry, ToolRegistration } from './tools.js';

export const PROGRAM_AUTHORING_SCOPE = 'program.authoring';

export const PROGRAM_TOOL_NAMES = {
  check: 'program.check',
  apply: 'program.apply',
  export: 'program.export',
  graph: 'program.graph',
} as const;

export const PROGRAM_TOOL_WIRE_NAMES = {
  check: 'core_program_check',
  apply: 'core_program_apply',
  export: 'core_program_export',
  graph: 'core_program_graph',
} as const;

const PROGRAM_CORE_TOOL_NAMES = new Set<string>([
  ...Object.values(PROGRAM_TOOL_NAMES),
  ...Object.values(PROGRAM_TOOL_WIRE_NAMES),
]);

export interface ProgramAuthoringLearning {
  conceptViews(): readonly ProgramGraphConcept[];
  commitProgramIntent(
    intent: unknown,
  ): Promise<{ status: 'accepted'; syncId: number } | { status: 'rejected'; error: unknown }>;
}

export interface RegisterProgramAuthoringToolsOptions {
  learning: ProgramAuthoringLearning;
}

const documentSchema: JsonSchema = {
  type: 'object',
  properties: {
    document: { type: 'object' },
  },
  required: ['document'],
  additionalProperties: false,
};

const exportSchema: JsonSchema = {
  type: 'object',
  properties: {
    program: {
      type: 'string',
      minLength: 1,
      maxLength: PROGRAM_ID_MAX_LENGTH,
      pattern: '^[a-z][a-z0-9-]{0,63}$',
    },
  },
  additionalProperties: false,
};

const emptySchema: JsonSchema = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

function jsonResult(payload: unknown): { content: string } {
  return { content: JSON.stringify(payload) };
}

function malformedArguments(message: string): { content: string; isError: true } {
  return {
    content: JSON.stringify({ ok: false, error: { code: 'invalid_request', message } }),
    isError: true,
  };
}

function unexpectedFailure(message = 'Program tool failed'): { content: string; isError: true } {
  return {
    content: JSON.stringify({ ok: false, error: { code: 'internal', message } }),
    isError: true,
  };
}

function onlyKeys(input: unknown, allowed: readonly string[]): input is Record<string, unknown> {
  if (!isRecord(input)) return false;
  return Object.keys(input).every((key) => allowed.includes(key));
}

function errorPayload(error: unknown): JsonValue {
  if (isRecord(error)) {
    const result: JsonObject = {};
    for (const key of ['code', 'message', 'retryable', 'domainCode', 'details'] as const) {
      const value = error[key];
      if (
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        typeof value === 'number' ||
        value === null ||
        (typeof value === 'object' && value !== undefined)
      ) {
        result[key] = value as JsonValue;
      }
    }
    if (Object.keys(result).length > 0) return result;
  }
  const message = error instanceof Error ? error.message : 'Program apply was rejected';
  return { code: 'rejected', message };
}

export function hasProgramAuthoringGrant(
  coreTools: boolean | readonly string[] | undefined,
  toolGroups: { enabled: boolean; groups: Record<string, boolean> } | undefined,
): boolean {
  if (toolGroups?.enabled !== true || toolGroups.groups.core !== true) return false;
  if (coreTools === true) return true;
  if (!Array.isArray(coreTools)) return false;
  return coreTools.some((name) => PROGRAM_CORE_TOOL_NAMES.has(name));
}

function register(
  registry: ToolRegistry,
  registration: Omit<ToolRegistration, 'owner' | 'group' | 'scope' | 'category' | 'requiredGrant'>,
): void {
  registry.register({
    ...registration,
    owner: { kind: 'core' },
    group: 'core',
    scope: PROGRAM_AUTHORING_SCOPE,
    category: 'other',
    requiredGrant: 'core',
  });
}

export function registerProgramAuthoringTools(
  registry: ToolRegistry,
  options: RegisterProgramAuthoringToolsOptions,
): void {
  const { learning } = options;

  register(registry, {
    name: PROGRAM_TOOL_NAMES.check,
    title: 'Check program document',
    description:
      'Validate a program document and diff it against the current learning graph without changing state.',
    inputSchema: documentSchema,
    execute: (input) => {
      if (!onlyKeys(input, ['document']) || !isRecord(input.document)) {
        return malformedArguments('Expected an object argument with a document object');
      }
      try {
        const validation = validateProgramDocument(input.document);
        if (!validation.ok) {
          return jsonResult({ ok: false, diagnostics: validation.errors });
        }
        const diff = diffProgramAgainstGraph(validation.document, learning.conceptViews());
        return jsonResult({ ok: true, document: validation.document, diff });
      } catch {
        return unexpectedFailure();
      }
    },
  });

  register(registry, {
    name: PROGRAM_TOOL_NAMES.apply,
    title: 'Apply program document',
    description:
      'Validate and atomically apply a program document to the learning graph, returning the change summary.',
    inputSchema: documentSchema,
    execute: async (input) => {
      if (!onlyKeys(input, ['document']) || !isRecord(input.document)) {
        return malformedArguments('Expected an object argument with a document object');
      }
      try {
        const validation = validateProgramDocument(input.document);
        if (!validation.ok) {
          return jsonResult({ ok: false, diagnostics: validation.errors });
        }
        const diff = diffProgramAgainstGraph(validation.document, learning.conceptViews());
        const result = await learning.commitProgramIntent({
          kind: 'applyProgram',
          document: validation.document,
        });
        if (result.status === 'rejected') {
          return jsonResult({ ok: false, error: errorPayload(result.error) });
        }
        return jsonResult({
          ok: true,
          document: validation.document,
          diff,
          summary: diff.summary,
          transaction: { status: 'accepted', syncId: result.syncId },
        });
      } catch {
        return unexpectedFailure();
      }
    },
  });

  register(registry, {
    name: PROGRAM_TOOL_NAMES.export,
    title: 'Export program document',
    description: 'Export the current learning graph as a deterministic program document.',
    inputSchema: exportSchema,
    execute: (input) => {
      if (!onlyKeys(input, ['program'])) {
        return malformedArguments('Expected an object argument with an optional program string');
      }
      const program = input.program;
      if (program !== undefined) {
        if (
          typeof program !== 'string' ||
          program.length < 1 ||
          program.length > PROGRAM_ID_MAX_LENGTH ||
          !PROGRAM_ID_PATTERN.test(program)
        ) {
          return malformedArguments('Program identifier must match ^[a-z][a-z0-9-]{0,63}$');
        }
      }
      try {
        const document = buildProgramDocument(
          { concepts: learning.conceptViews() },
          program !== undefined ? { program } : {},
        );
        return jsonResult({ ok: true, document });
      } catch {
        return unexpectedFailure();
      }
    },
  });

  register(registry, {
    name: PROGRAM_TOOL_NAMES.graph,
    title: 'Read learning graph',
    description: 'Read the current learning concept graph.',
    inputSchema: emptySchema,
    execute: (input) => {
      if (!onlyKeys(input, [])) {
        return malformedArguments('This tool does not accept arguments');
      }
      try {
        const concepts = learning.conceptViews();
        return jsonResult({ ok: true, concepts, count: concepts.length });
      } catch {
        return unexpectedFailure();
      }
    },
  });
}
