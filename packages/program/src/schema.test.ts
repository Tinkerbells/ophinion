import { describe, expect, test } from 'vitest';
import {
  PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
  PROGRAM_CONCEPT_ID_MAX_LENGTH,
  PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
  PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
  PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  PROGRAM_SCHEMA_VERSION,
  type ProgramDocumentInput,
} from './descriptor.js';
import { programDocumentJsonSchema, type ProgramDocumentJsonSchema } from './schema.js';
import { validateProgramDocument } from './validation.js';

const ALLOWED_KEYWORDS: Record<string, true> = {
  $schema: true,
  title: true,
  description: true,
  type: true,
  properties: true,
  required: true,
  additionalProperties: true,
  items: true,
  enum: true,
  const: true,
  minLength: true,
  maxLength: true,
  pattern: true,
  minimum: true,
  maximum: true,
  minItems: true,
  maxItems: true,
  minProperties: true,
  maxProperties: true,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function childSchemas(node: ProgramDocumentJsonSchema, path: string): Array<[string, unknown]> {
  const children: Array<[string, unknown]> = [];
  if (isObject(node.properties)) {
    for (const [name, child] of Object.entries(node.properties)) {
      children.push([`${path}.properties.${name}`, child]);
    }
  }
  if (isObject(node.items)) children.push([`${path}.items`, node.items]);
  if (isObject(node.additionalProperties)) {
    children.push([`${path}.additionalProperties`, node.additionalProperties]);
  }
  return children;
}

function unsupportedKeywords(node: ProgramDocumentJsonSchema, path = '$'): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(node)) {
    if (!Object.hasOwn(ALLOWED_KEYWORDS, key)) problems.push(`${path}.${key}`);
  }
  for (const [childPath, child] of childSchemas(node, path)) {
    if (isObject(child)) {
      problems.push(...unsupportedKeywords(child as ProgramDocumentJsonSchema, childPath));
    }
  }
  return problems;
}

function matchesRequiredKeys(
  schema: ProgramDocumentJsonSchema,
  value: Record<string, unknown>,
): boolean {
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  return required.every((key) => key in value);
}

function matchesPropertyEntries(
  schema: ProgramDocumentJsonSchema,
  properties: Record<string, ProgramDocumentJsonSchema>,
  value: Record<string, unknown>,
): boolean {
  for (const [key, entry] of Object.entries(value)) {
    const child = properties[key];
    if (child === undefined) {
      if (schema.additionalProperties === false) return false;
      continue;
    }
    if (!matchesSchema(child, entry)) return false;
  }
  return true;
}

function matchesObjectSchema(
  schema: ProgramDocumentJsonSchema,
  value: Record<string, unknown>,
): boolean {
  if (!matchesRequiredKeys(schema, value)) return false;
  const properties = isObject(schema.properties)
    ? (schema.properties as Record<string, ProgramDocumentJsonSchema>)
    : {};
  if (!matchesPropertyEntries(schema, properties, value)) return false;
  const size = Object.keys(value).length;
  if (typeof schema.minProperties === 'number' && size < schema.minProperties) return false;
  if (typeof schema.maxProperties === 'number' && size > schema.maxProperties) return false;
  return true;
}

function matchesArraySchema(schema: ProgramDocumentJsonSchema, value: unknown[]): boolean {
  if (typeof schema.minItems === 'number' && value.length < schema.minItems) return false;
  if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return false;
  if (!isObject(schema.items)) return true;
  return value.every((entry) => matchesSchema(schema.items as ProgramDocumentJsonSchema, entry));
}

function matchesStringSchema(schema: ProgramDocumentJsonSchema, value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (typeof schema.minLength === 'number' && value.length < schema.minLength) return false;
  if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return false;
  if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
    return false;
  }
  return true;
}

function matchesNumberSchema(
  schema: ProgramDocumentJsonSchema,
  type: string,
  value: unknown,
): boolean {
  if (typeof value !== 'number') return false;
  if (type === 'integer' && !Number.isInteger(value)) return false;
  if (typeof schema.minimum === 'number' && value < schema.minimum) return false;
  if (typeof schema.maximum === 'number' && value > schema.maximum) return false;
  return true;
}

/** Small gateway-like JSON Schema subset validator for shape tests. */
function matchesSchema(schema: ProgramDocumentJsonSchema, value: unknown): boolean {
  for (const key of Object.keys(schema)) {
    if (!Object.hasOwn(ALLOWED_KEYWORDS, key))
      throw new Error(`Unsupported schema keyword: ${key}`);
  }
  if ('const' in schema && value !== schema.const) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => entry === value)) return false;

  const type = schema.type;
  if (type === 'object') return isObject(value) && matchesObjectSchema(schema, value);
  if (type === 'array') return Array.isArray(value) && matchesArraySchema(schema, value);
  if (type === 'string') return matchesStringSchema(schema, value);
  if (type === 'number' || type === 'integer') {
    return matchesNumberSchema(schema, type, value);
  }
  return true;
}

const minimalDocument = {
  schemaVersion: PROGRAM_SCHEMA_VERSION,
  program: 'frontend-interview',
  concepts: [{ id: 'javascript-scope', title: 'Lexical scope', prerequisites: [] }],
};

const representativeDocument = {
  schemaVersion: PROGRAM_SCHEMA_VERSION,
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

function conceptSchema(schema = programDocumentJsonSchema()): Record<string, unknown> {
  const properties = schema.properties as Record<string, unknown>;
  const concepts = properties.concepts as Record<string, unknown>;
  return concepts.items as Record<string, unknown>;
}

describe('program document JSON schema', () => {
  test('exposes the expected v1 structure and bounds', () => {
    const schema = programDocumentJsonSchema();
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['schemaVersion', 'program', 'concepts']);
    const properties = schema.properties as Record<string, unknown>;
    expect(properties.schemaVersion).toEqual({ const: 1 });
    expect(properties.program).toEqual({
      type: 'string',
      minLength: 1,
      maxLength: PROGRAM_ID_MAX_LENGTH,
      pattern: PROGRAM_ID_PATTERN.source,
    });
    const concepts = properties.concepts as Record<string, unknown>;
    expect(concepts.type).toBe('array');
    expect(concepts.minItems).toBe(1);
    expect(concepts.maxItems).toBe(PROGRAM_CONCEPTS_MAX_COUNT);

    const concept = conceptSchema(schema);
    expect(concept.type).toBe('object');
    expect(concept.additionalProperties).toBe(false);
    expect(concept.required).toEqual(['id', 'title', 'prerequisites']);
    const conceptProperties = concept.properties as Record<string, Record<string, unknown>>;
    expect(conceptProperties.id).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: PROGRAM_CONCEPT_ID_MAX_LENGTH,
    });
    expect(conceptProperties.title).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
    });
    expect(conceptProperties.description).toMatchObject({
      type: 'string',
      maxLength: PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
    });
    expect(conceptProperties.description).not.toHaveProperty('minLength');
    expect(conceptProperties.topic).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
    });
    expect(conceptProperties.prerequisites).toMatchObject({
      type: 'array',
      maxItems: PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: PROGRAM_CONCEPT_ID_MAX_LENGTH,
      },
    });
  });

  test('uses only gateway-supported keywords and never evidence fields', () => {
    const schema = programDocumentJsonSchema();
    expect(unsupportedKeywords(schema)).toEqual([]);
    const conceptProperties = conceptSchema(schema).properties as Record<string, unknown>;
    expect(Object.keys(conceptProperties).sort()).toEqual([
      'description',
      'id',
      'prerequisites',
      'title',
      'topic',
    ]);
    const serialized = JSON.stringify(schema);
    expect(serialized).not.toMatch(/anyOf|oneOf|uniqueItems/);
  });

  test('accepts representative valid documents and shared validation agrees', () => {
    const schema = programDocumentJsonSchema();
    expect(matchesSchema(schema, minimalDocument)).toBe(true);
    expect(matchesSchema(schema, representativeDocument)).toBe(true);
    expect(validateProgramDocument(minimalDocument).ok).toBe(true);
    expect(validateProgramDocument(representativeDocument).ok).toBe(true);
  });

  test('rejects extra fields, evidence fields and out-of-bounds documents', () => {
    const schema = programDocumentJsonSchema();
    const concept = conceptSchema(schema);
    const conceptProps = concept.properties as Record<string, unknown>;

    expect(matchesSchema(schema, { ...minimalDocument, extra: true })).toBe(false);
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        schemaVersion: 2,
      }),
    ).toBe(false);
    expect(matchesSchema(schema, { ...minimalDocument, program: 'Bad ID' })).toBe(false);
    expect(matchesSchema(schema, { ...minimalDocument, program: 'a'.repeat(65) })).toBe(false);
    expect(matchesSchema(schema, { ...minimalDocument, concepts: [] })).toBe(false);
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: Array.from({ length: PROGRAM_CONCEPTS_MAX_COUNT + 1 }, (_, index) => ({
          id: `c-${index}`,
          title: `Concept ${index}`,
          prerequisites: [],
        })),
      }),
    ).toBe(false);

    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: [{ id: 'a', title: 'A', prerequisites: [], mastery: 1 }],
      }),
    ).toBe(false);
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: [{ id: 'a', title: 'A', prerequisites: [], evidence: [] }],
      }),
    ).toBe(false);
    // Prerequisites are required by the generation schema even though shared validation defaults them.
    expect(matchesSchema(schema, { ...minimalDocument, concepts: [{ id: 'a', title: 'A' }] })).toBe(
      false,
    );
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: [{ id: 'a', title: 'A', prerequisites: [''] }],
      }),
    ).toBe(false);
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: [
          {
            id: 'a',
            title: 'A',
            prerequisites: Array.from(
              { length: PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT + 1 },
              (_, index) => `p-${index}`,
            ),
          },
        ],
      }),
    ).toBe(false);
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: [
          {
            id: 'a',
            title: 'A',
            description: 'd'.repeat(PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH + 1),
            prerequisites: [],
          },
        ],
      }),
    ).toBe(false);
    expect(
      matchesSchema(schema, {
        ...minimalDocument,
        concepts: [
          {
            id: 'a',
            title: 'A',
            topic: 't'.repeat(PROGRAM_CONCEPT_TOPIC_MAX_LENGTH + 1),
            prerequisites: [],
          },
        ],
      }),
    ).toBe(false);
    expect(Object.keys(conceptProps)).not.toContain('mastery');
    expect(Object.keys(conceptProps)).not.toContain('evidence');
  });

  test('rejects evidence fields at the program document type level', () => {
    const evidenceDocumentAtTypeLevel = (): ProgramDocumentInput => ({
      schemaVersion: 1,
      program: 'frontend-interview',
      // @ts-expect-error program concept inputs do not allow evidence fields
      concepts: [{ id: 'a', title: 'A', mastery: 1 }],
    });
    expect(evidenceDocumentAtTypeLevel).toBeTypeOf('function');
  });
});
