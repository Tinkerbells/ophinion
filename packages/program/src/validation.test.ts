import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
  PROGRAM_CONCEPT_ID_MAX_LENGTH,
  PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
  PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
  PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_DEFAULT_TOPIC,
  PROGRAM_DIAGNOSTIC_CODES,
  PROGRAM_DOCUMENT_MAX_BYTES,
  type ProgramDiagnostic,
  type ProgramDocument,
} from './descriptor.js';
import { parseProgramDocument, validateProgramDocument } from './validation.js';

const baseDocument = {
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
  ],
};

function expectInvalid(input: unknown, code: string, path?: string): ProgramDiagnostic[] {
  const result = validateProgramDocument(input);
  expect(result.ok).toBe(false);
  expect(result.errors.some((error) => error.code === code)).toBe(true);
  if (path !== undefined) {
    expect(result.errors.some((error) => error.code === code && error.path === path)).toBe(true);
  }
  return result.errors;
}

function expectValid(input: unknown): ProgramDocument {
  const result = validateProgramDocument(input);
  if (!result.ok) {
    throw new Error(`Expected valid document, got ${JSON.stringify(result.errors)}`);
  }
  expect(result.errors).toEqual([]);
  return result.document;
}

describe('program document validation', () => {
  test('accepts a valid document and normalizes defaults', () => {
    const document = expectValid({
      schemaVersion: 1,
      program: 'minimal',
      concepts: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B', topic: 'topic-b', prerequisites: ['a'] },
      ],
    });
    expect(document).toEqual({
      schemaVersion: 1,
      program: 'minimal',
      concepts: [
        {
          id: 'a',
          title: 'A',
          topic: PROGRAM_DEFAULT_TOPIC,
          prerequisites: [],
        },
        {
          id: 'b',
          title: 'B',
          topic: 'topic-b',
          prerequisites: ['a'],
        },
      ],
    });
  });

  test('accepts an empty concept list', () => {
    expect(expectValid({ schemaVersion: 1, program: 'empty', concepts: [] }).concepts).toEqual([]);
  });

  test('accepts the documented example from docs/program-authoring.md', () => {
    const markdown = readFileSync(
      new URL('../../../docs/program-authoring.md', import.meta.url),
      'utf8',
    );
    const match = /```json\n([\s\S]*?)\n```/.exec(markdown);
    expect(match).not.toBeNull();
    const example = JSON.parse(match?.[1] ?? 'null') as unknown;
    const document = expectValid(example);
    expect(document.program).toBe('frontend-interview');
    expect(document.concepts.map((concept) => concept.id)).toEqual([
      'javascript-scope',
      'javascript-closures',
    ]);
  });

  test('rejects missing required root and concept fields with locations', () => {
    expectInvalid({}, PROGRAM_DIAGNOSTIC_CODES.missingField, 'schemaVersion');
    expectInvalid({ schemaVersion: 1 }, PROGRAM_DIAGNOSTIC_CODES.missingField, 'program');
    expectInvalid(
      { schemaVersion: 1, program: 'p' },
      PROGRAM_DIAGNOSTIC_CODES.missingField,
      'concepts',
    );
    expectInvalid(
      { schemaVersion: 1, program: 'p', concepts: [{ title: 'A' }] },
      PROGRAM_DIAGNOSTIC_CODES.missingField,
      'concepts[0].id',
    );
    expectInvalid(
      { schemaVersion: 1, program: 'p', concepts: [{ id: 'a' }] },
      PROGRAM_DIAGNOSTIC_CODES.missingField,
      'concepts[0].title',
    );
  });

  test('rejects non-object documents and wrong field types', () => {
    expectInvalid(null, PROGRAM_DIAGNOSTIC_CODES.invalidDocument, '$');
    expectInvalid([], PROGRAM_DIAGNOSTIC_CODES.invalidDocument, '$');
    expectInvalid('text', PROGRAM_DIAGNOSTIC_CODES.invalidDocument, '$');
    expectInvalid(
      { ...baseDocument, concepts: 'nope' },
      PROGRAM_DIAGNOSTIC_CODES.invalidType,
      'concepts',
    );
    expectInvalid({ ...baseDocument, program: 7 }, PROGRAM_DIAGNOSTIC_CODES.invalidType, 'program');
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', prerequisites: 'a' }] },
      PROGRAM_DIAGNOSTIC_CODES.invalidType,
      'concepts[0].prerequisites',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', prerequisites: [7] }] },
      PROGRAM_DIAGNOSTIC_CODES.invalidType,
      'concepts[0].prerequisites[0]',
    );
  });

  test('rejects unsupported schema versions', () => {
    expectInvalid(
      { ...baseDocument, schemaVersion: 2 },
      PROGRAM_DIAGNOSTIC_CODES.unsupportedSchemaVersion,
      'schemaVersion',
    );
    expectInvalid(
      { ...baseDocument, schemaVersion: '1' },
      PROGRAM_DIAGNOSTIC_CODES.unsupportedSchemaVersion,
      'schemaVersion',
    );
  });

  test('rejects blank identifiers, titles, topics and prerequisites', () => {
    expectInvalid(
      { ...baseDocument, program: '   ' },
      PROGRAM_DIAGNOSTIC_CODES.blankField,
      'program',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: '   ', title: 'A' }] },
      PROGRAM_DIAGNOSTIC_CODES.blankField,
      'concepts[0].id',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: '\t ' }] },
      PROGRAM_DIAGNOSTIC_CODES.blankField,
      'concepts[0].title',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', topic: ' ' }] },
      PROGRAM_DIAGNOSTIC_CODES.blankField,
      'concepts[0].topic',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', prerequisites: [' '] }] },
      PROGRAM_DIAGNOSTIC_CODES.blankField,
      'concepts[0].prerequisites[0]',
    );
  });

  test('rejects invalid program and concept identifiers', () => {
    expectInvalid(
      { ...baseDocument, program: 'Upper' },
      PROGRAM_DIAGNOSTIC_CODES.invalidProgramId,
      'program',
    );
    expectInvalid(
      { ...baseDocument, program: '1starts-with-digit' },
      PROGRAM_DIAGNOSTIC_CODES.invalidProgramId,
      'program',
    );
    expectInvalid(
      { ...baseDocument, program: 'a'.repeat(65) },
      PROGRAM_DIAGNOSTIC_CODES.invalidProgramId,
      'program',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'bad\nid', title: 'A' }] },
      PROGRAM_DIAGNOSTIC_CODES.invalidConceptId,
      'concepts[0].id',
    );
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', prerequisites: ['bad\u0007id'] }] },
      PROGRAM_DIAGNOSTIC_CODES.invalidPrerequisiteId,
      'concepts[0].prerequisites[0]',
    );
  });

  test('rejects overlong fields against the learning-core bounds', () => {
    expectInvalid(
      {
        ...baseDocument,
        concepts: [{ id: 'a'.repeat(PROGRAM_CONCEPT_ID_MAX_LENGTH + 1), title: 'A' }],
      },
      PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
      'concepts[0].id',
    );
    expectInvalid(
      {
        ...baseDocument,
        concepts: [{ id: 'a', title: 't'.repeat(PROGRAM_CONCEPT_TITLE_MAX_LENGTH + 1) }],
      },
      PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
      'concepts[0].title',
    );
    expectInvalid(
      {
        ...baseDocument,
        concepts: [
          {
            id: 'a',
            title: 'A',
            description: 'd'.repeat(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH + 1),
          },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
      'concepts[0].description',
    );
    expectInvalid(
      {
        ...baseDocument,
        concepts: [
          { id: 'a', title: 'A', topic: 't'.repeat(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH + 1) },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
      'concepts[0].topic',
    );
  });

  test('rejects duplicate concept identifiers', () => {
    const errors = expectInvalid(
      {
        ...baseDocument,
        concepts: [
          { id: 'a', title: 'A' },
          { id: 'a', title: 'Again' },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.duplicateConceptId,
      'concepts[1].id',
    );
    expect(
      errors.find((error) => error.code === PROGRAM_DIAGNOSTIC_CODES.duplicateConceptId),
    ).toMatchObject({ conceptId: 'a' });
  });

  test('rejects duplicate prerequisite references', () => {
    expectInvalid(
      {
        ...baseDocument,
        concepts: [
          { id: 'a', title: 'A' },
          { id: 'b', title: 'B', prerequisites: ['a', 'a'] },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.duplicatePrerequisite,
      'concepts[1].prerequisites[1]',
    );
  });

  test('rejects unresolved and self prerequisites with offending concept', () => {
    const unresolved = expectInvalid(
      {
        ...baseDocument,
        concepts: [
          { id: 'a', title: 'A' },
          { id: 'b', title: 'B', prerequisites: ['missing'] },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.unresolvedPrerequisite,
      'concepts[1].prerequisites[0]',
    );
    expect(
      unresolved.find((error) => error.code === PROGRAM_DIAGNOSTIC_CODES.unresolvedPrerequisite),
    ).toMatchObject({ conceptId: 'b' });

    const self = expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', prerequisites: ['a'] }] },
      PROGRAM_DIAGNOSTIC_CODES.selfPrerequisite,
      'concepts[0].prerequisites[0]',
    );
    expect(
      self.find((error) => error.code === PROGRAM_DIAGNOSTIC_CODES.selfPrerequisite),
    ).toMatchObject({ conceptId: 'a' });
  });

  test('rejects direct and transitive prerequisite cycles', () => {
    const direct = expectInvalid(
      {
        ...baseDocument,
        concepts: [
          { id: 'a', title: 'A', prerequisites: ['b'] },
          { id: 'b', title: 'B', prerequisites: ['a'] },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.prerequisiteCycle,
    );
    expect(
      direct.find((error) => error.code === PROGRAM_DIAGNOSTIC_CODES.prerequisiteCycle),
    ).toMatchObject({ conceptId: 'b', path: 'concepts[1].prerequisites[0]' });

    const transitive = expectInvalid(
      {
        ...baseDocument,
        concepts: [
          { id: 'a', title: 'A', prerequisites: ['c'] },
          { id: 'b', title: 'B', prerequisites: ['a'] },
          { id: 'c', title: 'C', prerequisites: ['b'] },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.prerequisiteCycle,
    );
    expect(transitive.some((error) => error.message.includes('->'))).toBe(true);
  });

  test('rejects unknown fields and evidence-shaped fields instead of ignoring them', () => {
    expectInvalid({ ...baseDocument, extra: true }, PROGRAM_DIAGNOSTIC_CODES.unknownField, 'extra');
    expectInvalid(
      { ...baseDocument, concepts: [{ id: 'a', title: 'A', color: 'red' }] },
      PROGRAM_DIAGNOSTIC_CODES.unknownField,
      'concepts[0].color',
    );
    for (const field of ['attempts', 'mastery', 'stage', 'dueAt', 'plan', 'schedules']) {
      expectInvalid(
        { ...baseDocument, [field]: { anything: true } },
        PROGRAM_DIAGNOSTIC_CODES.evidenceNotAllowed,
        field,
      );
      expectInvalid(
        { ...baseDocument, concepts: [{ id: 'a', title: 'A', [field]: [] }] },
        PROGRAM_DIAGNOSTIC_CODES.evidenceNotAllowed,
        `concepts[0].${field}`,
      );
    }
  });

  test('rejects too many concepts and prerequisites', () => {
    const concepts = Array.from({ length: PROGRAM_CONCEPTS_MAX_COUNT + 1 }, (_, index) => ({
      id: `concept-${index}`,
      title: `Concept ${index}`,
    }));
    expectInvalid(
      { schemaVersion: 1, program: 'big', concepts },
      PROGRAM_DIAGNOSTIC_CODES.tooManyConcepts,
      'concepts',
    );

    const prerequisites = Array.from(
      { length: PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT + 1 },
      (_, index) => `prereq-${index}`,
    );
    expectInvalid(
      {
        schemaVersion: 1,
        program: 'big-prereqs',
        concepts: [{ id: 'a', title: 'A', prerequisites }],
      },
      PROGRAM_DIAGNOSTIC_CODES.tooManyPrerequisites,
      'concepts[0].prerequisites',
    );
  });

  test('rejects oversize input before inspecting fields', () => {
    const oversize = {
      schemaVersion: 1,
      program: 'oversize',
      concepts: [
        {
          id: 'a',
          title: 'A',
          description: 'x'.repeat(PROGRAM_DOCUMENT_MAX_BYTES),
        },
      ],
    };
    const result = validateProgramDocument(oversize);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      expect.objectContaining({ code: PROGRAM_DIAGNOSTIC_CODES.oversize, path: '$' }),
    ]);

    const resultWithBytes = validateProgramDocument(baseDocument, {
      byteLength: PROGRAM_DOCUMENT_MAX_BYTES + 1,
    });
    expect(resultWithBytes.ok).toBe(false);
    expect(resultWithBytes.errors[0]?.code).toBe(PROGRAM_DIAGNOSTIC_CODES.oversize);
  });

  test('reports all independent local errors with stable paths', () => {
    const errors = expectInvalid(
      {
        schemaVersion: 1,
        program: 'p',
        unknownRoot: 1,
        concepts: [
          { id: 'a', title: 'A', mastery: 'mastered' },
          { id: 'a', title: '', prerequisites: ['missing'] },
          { id: 'c', title: 'C', prerequisites: ['c'] },
        ],
      },
      PROGRAM_DIAGNOSTIC_CODES.unknownField,
    );
    const codes = new Set(errors.map((error) => error.code));
    expect(codes.has(PROGRAM_DIAGNOSTIC_CODES.unknownField)).toBe(true);
    expect(codes.has(PROGRAM_DIAGNOSTIC_CODES.evidenceNotAllowed)).toBe(true);
    expect(codes.has(PROGRAM_DIAGNOSTIC_CODES.blankField)).toBe(true);
    expect(codes.has(PROGRAM_DIAGNOSTIC_CODES.duplicateConceptId)).toBe(true);
    expect(codes.has(PROGRAM_DIAGNOSTIC_CODES.unresolvedPrerequisite)).toBe(true);
    expect(codes.has(PROGRAM_DIAGNOSTIC_CODES.selfPrerequisite)).toBe(true);
    expect(errors.some((error) => error.path === 'concepts[1].title')).toBe(true);
  });

  test('parses raw JSON text and bytes with parse-time diagnostics', () => {
    const text = JSON.stringify(baseDocument);
    expect(parseProgramDocument(text).ok).toBe(true);
    expect(parseProgramDocument(new TextEncoder().encode(text)).ok).toBe(true);

    const invalidJson = parseProgramDocument('{ nope');
    expect(invalidJson.ok).toBe(false);
    expect(invalidJson.errors).toEqual([
      expect.objectContaining({ code: PROGRAM_DIAGNOSTIC_CODES.invalidJson, path: '$' }),
    ]);

    const oversize = parseProgramDocument(`"${'x'.repeat(PROGRAM_DOCUMENT_MAX_BYTES)}"`);
    expect(oversize.ok).toBe(false);
    expect(oversize.errors[0]?.code).toBe(PROGRAM_DIAGNOSTIC_CODES.oversize);
  });
});
