import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import {
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_DEFAULT_EXPORT_ID,
  PROGRAM_DEFAULT_TOPIC,
  PROGRAM_DOCUMENT_MAX_BYTES,
  PROGRAM_SCHEMA_VERSION,
  type ProgramDocument,
  type ProgramGraphConcept,
} from './descriptor.js';
import {
  buildProgramDocument,
  programDocumentDigest,
  serializeProgramDocument,
} from './document.js';
import { diffProgramAgainstGraph } from './diff.js';
import { sha256Hex } from './sha256.js';
import { parseProgramDocument, validateProgramDocument } from './validation.js';

const graph: ProgramGraphConcept[] = [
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
    description: 'Explain declaration and initialization phases.',
    topic: 'javascript',
    prerequisites: ['javascript-scope'],
  },
];

describe('program export and serialization', () => {
  test('builds a deterministic document sorted by concept id and prerequisites', () => {
    const unsorted: ProgramGraphConcept[] = [
      {
        id: 'z',
        title: 'Z',
        topic: 'topic',
        prerequisites: ['y', 'x'],
      },
      {
        id: 'a',
        title: 'A',
        description: 'First',
        topic: 'general',
        prerequisites: [],
      },
      { id: 'x', title: 'X', topic: 'general', prerequisites: [] },
      { id: 'y', title: 'Y', topic: 'general', prerequisites: [] },
    ];
    const document = buildProgramDocument(unsorted);
    expect(document).toEqual({
      schemaVersion: PROGRAM_SCHEMA_VERSION,
      program: PROGRAM_DEFAULT_EXPORT_ID,
      concepts: [
        { id: 'a', title: 'A', description: 'First', topic: 'general', prerequisites: [] },
        { id: 'x', title: 'X', topic: 'general', prerequisites: [] },
        { id: 'y', title: 'Y', topic: 'general', prerequisites: [] },
        { id: 'z', title: 'Z', topic: 'topic', prerequisites: ['x', 'y'] },
      ],
    });
    expect(serializeProgramDocument(document)).toBe(serializeProgramDocument(document));
    expect(validateProgramDocument(document).ok).toBe(true);
  });

  test('accepts a custom program identifier and graph object form', () => {
    const document = buildProgramDocument({ concepts: graph }, { program: 'custom-program' });
    expect(document.program).toBe('custom-program');
    expect(document.concepts).toHaveLength(3);
    expect(buildProgramDocument(graph)).toEqual(buildProgramDocument({ concepts: graph }));
  });

  test('rejects invalid export options and oversize graphs', () => {
    expect(() => buildProgramDocument(graph, { program: 'Bad' })).toThrow(RangeError);
    const tooMany = Array.from({ length: PROGRAM_CONCEPTS_MAX_COUNT + 1 }, (_, index) => ({
      id: `c-${index}`,
      title: 'C',
      topic: 'general',
      prerequisites: [],
    }));
    expect(() => buildProgramDocument(tooMany)).toThrow(RangeError);
  });

  test('exports an empty graph as a valid empty document', () => {
    const document = buildProgramDocument([]);
    expect(document).toEqual({
      schemaVersion: 1,
      program: PROGRAM_DEFAULT_EXPORT_ID,
      concepts: [],
    });
    const validated = validateProgramDocument(document);
    expect(validated.ok).toBe(true);
    const parsed = parseProgramDocument(serializeProgramDocument(document));
    expect(parsed.ok).toBe(true);
    expect(diffProgramAgainstGraph(document, []).summary).toEqual({
      created: 0,
      updated: 0,
      unchanged: 0,
      prerequisitesChanged: 0,
    });
  });

  test('round-trips export through validation and diff without changes', () => {
    const document = buildProgramDocument(graph, { program: 'javascript-program' });
    expect(validateProgramDocument(document)).toEqual({
      ok: true,
      document,
      errors: [],
    });
    const diff = diffProgramAgainstGraph(document, graph);
    expect(diff.updated).toEqual([]);
    expect(diff.created).toEqual([]);
    expect(diff.prerequisitesChanged).toEqual([]);
    expect(diff.unchanged).toEqual(document.concepts.map((concept) => concept.id));

    const serialized = serializeProgramDocument(document);
    const parsed = parseProgramDocument(serialized);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('expected parsed document');
    expect(programDocumentDigest(parsed.document)).toBe(programDocumentDigest(document));

    const reordered: ProgramDocument = {
      schemaVersion: 1,
      program: document.program,
      concepts: [...document.concepts].reverse().map((concept) => ({
        ...concept,
        prerequisites: [...concept.prerequisites].reverse(),
      })),
    };
    expect(serializeProgramDocument(reordered)).toBe(serialized);
  });

  test('serializes canonical field order regardless of object insertion order', () => {
    const pretty = serializeProgramDocument(
      {
        concepts: [
          {
            prerequisites: [],
            topic: PROGRAM_DEFAULT_TOPIC,
            description: 'Desc',
            title: 'A',
            id: 'a',
          },
        ],
        program: 'p',
        schemaVersion: 1,
      } as ProgramDocument,
      { pretty: true },
    );
    expect(pretty).toBe(
      [
        '{',
        '  "schemaVersion": 1,',
        '  "program": "p",',
        '  "concepts": [',
        '    {',
        '      "id": "a",',
        '      "title": "A",',
        '      "description": "Desc",',
        '      "topic": "general",',
        '      "prerequisites": []',
        '    }',
        '  ]',
        '}',
        '',
      ].join('\n'),
    );
    const compact = serializeProgramDocument(
      {
        schemaVersion: 1,
        program: 'p',
        concepts: [
          { id: 'a', title: 'A', description: 'Desc', topic: 'general', prerequisites: [] },
        ],
      },
      { pretty: false },
    );
    expect(compact).toBe(
      '{"schemaVersion":1,"program":"p","concepts":[{"id":"a","title":"A","description":"Desc","topic":"general","prerequisites":[]}]}',
    );
    expect(compact).not.toContain('\n');
  });

  test('digest is deterministic and independent of input ordering', () => {
    const left = buildProgramDocument(graph);
    const right = buildProgramDocument([...graph].reverse());
    expect(programDocumentDigest(left)).toBe(programDocumentDigest(right));
    expect(programDocumentDigest(left)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('sha256Hex matches known vectors and node:crypto', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    for (const value of [
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      'Привет, мир!',
      '\0\u0001\u00ff',
    ]) {
      expect(sha256Hex(value)).toBe(createHash('sha256').update(value, 'utf8').digest('hex'));
    }
    const bytes = new TextEncoder().encode('raw-bytes');
    expect(sha256Hex(bytes)).toBe(createHash('sha256').update(bytes).digest('hex'));

    const bigDocument = buildProgramDocument(
      Array.from({ length: 20 }, (_, index) => ({
        id: `concept-${index}`,
        title: `Concept ${index}`,
        description: 'd'.repeat(1024),
        topic: 'general',
        prerequisites: index > 0 ? [`concept-${index - 1}`] : [],
      })),
    );
    expect(serializeProgramDocument(bigDocument, { pretty: false }).length).toBeLessThan(
      PROGRAM_DOCUMENT_MAX_BYTES,
    );
  });
});
