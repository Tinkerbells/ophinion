import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  PROGRAM_CONCEPT_STATUSES,
  type ProgramDiagnostic,
  type ProgramDocument,
} from '@ophinion/program';
import {
  PROGRAM_GENERATION_GOAL_MAX_LENGTH,
  PROGRAM_GENERATION_ID_MAX_LENGTH,
  PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH,
  PROGRAM_GENERATION_LIST_DEFAULT_LIMIT,
  PROGRAM_GENERATION_LIST_MAX_LIMIT,
  PROGRAM_GENERATION_MATERIAL_MAX_LENGTH,
  PROGRAM_GENERATION_MAX_ATTEMPTS,
  PROGRAM_GENERATION_STATUSES,
  PROGRAM_GENERATION_TITLE_MAX_LENGTH,
  type ProgramGenerationRecord,
  type ProgramGenerationRequest,
  type ProgramGenerationSource,
} from './descriptor.js';
import {
  ProgramDiffSchema,
  ProgramDocumentSchema,
  ProgramGenerationIdArgsSchema,
  ProgramGenerationListArgsSchema,
  ProgramGenerationListResultSchema,
  ProgramGenerationRecordSchema,
  ProgramGenerationRequestSchema,
  ProgramGenerationSourceSchema,
} from './schemas.js';
import type { ProgramGenerationError, ProgramGenerationSourceSummary } from './descriptor.js';
import type { ProgramDiff } from '@ophinion/program';

const now = '2026-12-26T12:00:00.000Z';
const earlier = '2026-12-26T11:55:00.000Z';

const document: ProgramDocument = {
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

const diff: ProgramDiff = {
  concepts: [
    {
      id: 'javascript-scope',
      status: 'created',
      fields: {},
      prerequisites: { added: [], removed: [] },
    },
    {
      id: 'javascript-closures',
      status: 'updated',
      fields: {
        title: { from: 'Closure', to: 'Closures' },
        description: { from: null, to: 'Explain closures.' },
        topic: { from: 'general', to: 'javascript' },
      },
      prerequisites: { added: ['javascript-scope'], removed: [] },
    },
  ],
  created: ['javascript-scope'],
  updated: ['javascript-closures'],
  unchanged: [],
  prerequisitesChanged: ['javascript-closures'],
  summary: { created: 1, updated: 1, unchanged: 0, prerequisitesChanged: 1 },
};

const diagnostics: ProgramDiagnostic[] = [
  {
    code: 'program.unresolved_prerequisite',
    message: 'Prerequisite "missing" is not defined in the document',
    path: 'concepts[0].prerequisites[0]',
    conceptId: 'javascript-closures',
  },
];

const error: ProgramGenerationError = {
  code: 'program_invalid_output',
  message: 'Generated document failed validation',
  retryable: false,
};

const readyRecord: ProgramGenerationRecord = {
  id: 'generation-1',
  source: { kind: 'chat', chatSessionId: 'session-1', title: 'Algebra review' },
  instruction: 'Focus on practical examples',
  status: 'ready',
  attempts: 1,
  maxAttempts: PROGRAM_GENERATION_MAX_ATTEMPTS,
  document,
  digest: 'a'.repeat(64),
  diff,
  diagnostics,
  taskId: 'task-1',
  createdAt: earlier,
  updatedAt: now,
  finishedAt: now,
  appliedAt: null,
  rejectedAt: null,
  appliedSyncId: null,
};

const failedRecord: ProgramGenerationRecord = {
  id: 'generation-2',
  source: { kind: 'material', title: 'Course notes' },
  status: 'failed',
  attempts: 2,
  maxAttempts: PROGRAM_GENERATION_MAX_ATTEMPTS,
  error,
  diagnostics,
  createdAt: earlier,
  updatedAt: now,
  finishedAt: now,
};

function validRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: { kind: 'goal', text: 'Prepare for a frontend interview' },
    instruction: 'Start with JavaScript fundamentals',
    route: { configId: 'cfg-1', model: 'openai/gpt-4o', reasoningLevel: 'high' },
    idempotencyKey: 'generation-key-1',
    budget: { maxWallMs: 60_000, maxOutputTokens: 4000, maxCostUsd: 0.5 },
    deadlineAt: '2030-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function expectRejected(
  schema: { safeParse: (value: unknown) => { success: boolean } },
  value: unknown,
): void {
  expect(schema.safeParse(value).success).toBe(false);
}

describe('program generation protocol descriptor', () => {
  test('defines the lifecycle statuses and bounds', () => {
    expect(PROGRAM_GENERATION_STATUSES).toEqual([
      'queued',
      'running',
      'ready',
      'failed',
      'cancelled',
      'applied',
      'rejected',
    ]);
    expect(PROGRAM_GENERATION_GOAL_MAX_LENGTH).toBe(8000);
    expect(PROGRAM_GENERATION_MATERIAL_MAX_LENGTH).toBe(24_000);
    expect(PROGRAM_GENERATION_TITLE_MAX_LENGTH).toBe(256);
    expect(PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH).toBe(4000);
    expect(PROGRAM_GENERATION_ID_MAX_LENGTH).toBe(128);
    expect(PROGRAM_GENERATION_LIST_DEFAULT_LIMIT).toBe(20);
    expect(PROGRAM_GENERATION_LIST_MAX_LIMIT).toBe(50);
    expect(PROGRAM_GENERATION_MAX_ATTEMPTS).toBe(2);
  });

  test('descriptor has no runtime imports', () => {
    const source = readFileSync(new URL('./descriptor.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/^import (?!type )/m);
    expect(source).not.toMatch(/from ['"]zod['"]/);
  });
});

describe('program generation sources and requests', () => {
  test('accepts goal, material and chat sources with bounded fields', () => {
    const sources: ProgramGenerationSource[] = [
      { kind: 'goal', text: 'Prepare for interviews' },
      { kind: 'material', text: 'Pasted notes\nwith lines' },
      { kind: 'material', title: 'Course notes', text: 'Pasted notes' },
      { kind: 'chat', sessionId: 'session-1' },
    ];
    for (const source of sources) {
      expect(ProgramGenerationSourceSchema.parse(source)).toEqual(source);
    }
    const parsed = ProgramGenerationRequestSchema.parse(validRequest());
    expect(parsed).toEqual(validRequest());
  });

  test('rejects unknown source fields, multiple source fields and invalid source kinds', () => {
    expectRejected(ProgramGenerationSourceSchema, {
      kind: 'goal',
      text: 'x',
      sessionId: 'session-1',
    });
    expectRejected(ProgramGenerationSourceSchema, {
      kind: 'material',
      title: 'Notes',
      text: 'x',
      extra: true,
    });
    expectRejected(ProgramGenerationSourceSchema, { kind: 'unknown', text: 'x' });
    expectRejected(ProgramGenerationSourceSchema, { kind: 'goal', text: '   ' });
    expectRejected(ProgramGenerationSourceSchema, { kind: 'goal', text: 'a\u0000b' });
    expectRejected(ProgramGenerationSourceSchema, { kind: 'chat', sessionId: 'bad\nid' });
    expectRejected(ProgramGenerationSourceSchema, { kind: 'chat', sessionId: 'a'.repeat(129) });
    expectRejected(ProgramGenerationSourceSchema, {
      kind: 'material',
      title: '   ',
      text: 'x',
    });
    expectRejected(ProgramGenerationSourceSchema, {
      kind: 'material',
      title: 't'.repeat(PROGRAM_GENERATION_TITLE_MAX_LENGTH + 1),
      text: 'x',
    });
  });

  test('enforces source text bounds before queueing', () => {
    expect(
      ProgramGenerationSourceSchema.safeParse({
        kind: 'goal',
        text: 'g'.repeat(PROGRAM_GENERATION_GOAL_MAX_LENGTH),
      }).success,
    ).toBe(true);
    expectRejected(ProgramGenerationSourceSchema, {
      kind: 'goal',
      text: 'g'.repeat(PROGRAM_GENERATION_GOAL_MAX_LENGTH + 1),
    });
    expect(
      ProgramGenerationSourceSchema.safeParse({
        kind: 'material',
        text: 'm'.repeat(PROGRAM_GENERATION_MATERIAL_MAX_LENGTH),
      }).success,
    ).toBe(true);
    expectRejected(ProgramGenerationSourceSchema, {
      kind: 'material',
      text: 'm'.repeat(PROGRAM_GENERATION_MATERIAL_MAX_LENGTH + 1),
    });
  });

  test('validates request options and rejects unknown, blank or malformed fields', () => {
    const minimal = { source: { kind: 'chat', sessionId: 'session-1' }, idempotencyKey: 'key-1' };
    expect(ProgramGenerationRequestSchema.parse(minimal)).toEqual(minimal);

    const invalidRequests: Record<string, unknown>[] = [
      { ...minimal, source: undefined },
      { ...minimal, sources: [minimal.source] },
      { ...minimal, source: { kind: 'goal', text: 'x' }, extra: true },
      { ...minimal, instruction: '   ' },
      { ...minimal, instruction: 'i'.repeat(PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH + 1) },
      { ...minimal, idempotencyKey: '' },
      { ...minimal, idempotencyKey: '   ' },
      { ...minimal, idempotencyKey: 'k'.repeat(129) },
      { ...minimal, deadlineAt: 'not-a-date' },
      { ...minimal, route: { configId: '', model: 'm' } },
      { ...minimal, budget: { maxWallMs: 0 } },
    ];
    for (const candidate of invalidRequests) {
      expectRejected(ProgramGenerationRequestSchema, candidate);
    }
  });
});

describe('program generation records', () => {
  test('round-trips canonical ready and failed records', () => {
    expect(ProgramGenerationRecordSchema.parse(readyRecord)).toEqual(readyRecord);
    expect(ProgramGenerationRecordSchema.parse(failedRecord)).toEqual(failedRecord);
  });

  test('omits absent optional fields and accepts null lifecycle fields', () => {
    const minimal: ProgramGenerationRecord = {
      id: 'generation-3',
      source: { kind: 'goal' },
      status: 'queued',
      attempts: 0,
      maxAttempts: 1,
      createdAt: earlier,
      updatedAt: earlier,
      finishedAt: null,
      appliedAt: null,
      rejectedAt: null,
      appliedSyncId: null,
    };
    const parsed = ProgramGenerationRecordSchema.parse(minimal);
    expect(parsed).toEqual(minimal);
    expect(parsed).not.toHaveProperty('instruction');
    expect(parsed).not.toHaveProperty('document');
    expect(parsed).not.toHaveProperty('error');
  });

  test('rejects internal fields, unknown fields and invalid statuses or bounds', () => {
    const summary: ProgramGenerationSourceSummary = { kind: 'goal' };
    const minimal: ProgramGenerationRecord = {
      id: 'generation-4',
      source: summary,
      status: 'queued',
      attempts: 0,
      maxAttempts: 1,
      createdAt: earlier,
      updatedAt: earlier,
    };
    const invalidRecords: Record<string, unknown>[] = [
      { ...minimal, callerId: 'local' },
      { ...minimal, idempotencyKey: 'key-1' },
      { ...minimal, payloadHash: 'hash' },
      { ...minimal, prompt: 'raw prompt' },
      { ...minimal, status: 'pending' },
      { ...minimal, attempts: 3 },
      { ...minimal, attempts: -1 },
      { ...minimal, maxAttempts: 0 },
      { ...minimal, maxAttempts: 3 },
      { ...minimal, createdAt: 'bad-date' },
      { ...minimal, updatedAt: 'bad-date' },
      { ...minimal, finishedAt: 'bad-date' },
      { ...minimal, appliedSyncId: -1 },
      { ...minimal, digest: 'ABC' },
      { ...minimal, extra: true },
    ];
    for (const candidate of invalidRecords) {
      expectRejected(ProgramGenerationRecordSchema, candidate);
    }
    expectRejected(ProgramGenerationRecordSchema, {
      ...readyRecord,
      document: { ...document, mastery: 1 },
    });
    expectRejected(ProgramGenerationRecordSchema, {
      ...readyRecord,
      source: { ...readyRecord.source, extra: true },
    });
    expectRejected(ProgramGenerationRecordSchema, {
      ...failedRecord,
      error: { ...error, retryable: 'no' },
    });
    expectRejected(ProgramGenerationRecordSchema, {
      ...failedRecord,
      diagnostics: [{ ...diagnostics[0], extra: true }],
    });
  });

  test('validates document and diff structural shapes and bounds', () => {
    expect(ProgramDocumentSchema.parse(document)).toEqual(document);
    expect(ProgramDiffSchema.parse(diff)).toEqual(diff);
    expect(
      ProgramDocumentSchema.safeParse({
        ...document,
        concepts: [{ id: 'a', title: 'A', topic: 'general', prerequisites: [] }],
      }).success,
    ).toBe(true);

    expectRejected(ProgramDocumentSchema, { ...document, extra: true });
    expectRejected(ProgramDocumentSchema, {
      ...document,
      concepts: [{ ...document.concepts[0], mastery: 1 }],
    });
    expectRejected(ProgramDocumentSchema, { ...document, concepts: [] });
    expectRejected(ProgramDocumentSchema, {
      ...document,
      concepts: [{ id: 'a', title: '   ', topic: 'general', prerequisites: [] }],
    });
    expectRejected(ProgramDocumentSchema, {
      ...document,
      concepts: [
        {
          id: 'a',
          title: 'A',
          description: 'd'.repeat(4097),
          topic: 'general',
          prerequisites: [],
        },
      ],
    });
    expectRejected(ProgramDocumentSchema, {
      ...document,
      concepts: [{ ...document.concepts[0], id: '   ' }],
    });
    expect(
      PROGRAM_CONCEPT_STATUSES.every(
        (status) =>
          ProgramDiffSchema.safeParse({
            ...diff,
            concepts: [{ id: 'a', status, fields: {}, prerequisites: { added: [], removed: [] } }],
            created: [],
            updated: [],
            unchanged: [],
            prerequisitesChanged: [],
            summary: { created: 0, updated: 0, unchanged: 0, prerequisitesChanged: 0 },
          }).success,
      ),
    ).toBe(true);
    expectRejected(ProgramDiffSchema, { ...diff, extra: true });
    expectRejected(ProgramDiffSchema, {
      ...diff,
      concepts: [{ ...diff.concepts[0], status: 'removed' }],
    });
    expectRejected(ProgramDiffSchema, {
      ...diff,
      concepts: [{ ...diff.concepts[0], fields: { mastery: { from: 0, to: 1 } } }],
    });
    expectRejected(ProgramDiffSchema, {
      ...diff,
      summary: { ...diff.summary, extra: 1 },
    });
  });

  test('validates list args, ids and list result bounds', () => {
    expect(ProgramGenerationIdArgsSchema.parse({ generationId: 'generation-1' })).toEqual({
      generationId: 'generation-1',
    });
    expectRejected(ProgramGenerationIdArgsSchema, { generationId: '' });
    expectRejected(ProgramGenerationIdArgsSchema, { generationId: 'g', extra: true });
    expect(ProgramGenerationListArgsSchema.parse({})).toEqual({});
    expect(ProgramGenerationListArgsSchema.parse({ limit: 1 })).toEqual({ limit: 1 });
    expect(
      ProgramGenerationListArgsSchema.parse({ limit: PROGRAM_GENERATION_LIST_MAX_LIMIT }),
    ).toEqual({ limit: PROGRAM_GENERATION_LIST_MAX_LIMIT });
    expectRejected(ProgramGenerationListArgsSchema, { limit: 0 });
    expectRejected(ProgramGenerationListArgsSchema, {
      limit: PROGRAM_GENERATION_LIST_MAX_LIMIT + 1,
    });
    expectRejected(ProgramGenerationListArgsSchema, { limit: 1.5 });
    expectRejected(ProgramGenerationListArgsSchema, { limit: 5, extra: true });

    const listResult = { generations: [readyRecord, failedRecord] };
    expect(ProgramGenerationListResultSchema.parse(listResult)).toEqual(listResult);
    expectRejected(ProgramGenerationListResultSchema, { generations: [readyRecord], extra: true });
    expectRejected(ProgramGenerationListResultSchema, {
      generations: Array.from({ length: PROGRAM_GENERATION_LIST_MAX_LIMIT + 1 }, (_, index) => ({
        ...readyRecord,
        id: `generation-${index}`,
      })),
    });
  });

  test('accepts a full request as ProgramGenerationRequest', () => {
    const request: ProgramGenerationRequest = ProgramGenerationRequestSchema.parse(validRequest());
    expect(request.source).toEqual({ kind: 'goal', text: 'Prepare for a frontend interview' });
  });
});
