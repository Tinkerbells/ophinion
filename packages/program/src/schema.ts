// JSON Schema for program generation structured output. Uses only keywords accepted by the LLM
// gateway schema validator; shared semantic validation remains the authority for duplicates,
// prerequisite resolution/cycles, evidence fields and byte limits.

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
} from './descriptor.js';

export type ProgramDocumentJsonSchema = { [key: string]: ProgramJsonSchemaValue };

export type ProgramJsonSchemaValue =
  string | number | boolean | null | ProgramJsonSchemaValue[] | ProgramDocumentJsonSchema;

/** JSON Schema handed to the LLM gateway for program document generation. */
export function programDocumentJsonSchema(): ProgramDocumentJsonSchema {
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'ProgramDocument',
    description: 'A validated learning program document with concept prerequisites.',
    type: 'object',
    additionalProperties: false,
    required: ['schemaVersion', 'program', 'concepts'],
    properties: {
      schemaVersion: { const: PROGRAM_SCHEMA_VERSION },
      program: {
        type: 'string',
        minLength: 1,
        maxLength: PROGRAM_ID_MAX_LENGTH,
        pattern: PROGRAM_ID_PATTERN.source,
      },
      concepts: {
        type: 'array',
        minItems: 1,
        maxItems: PROGRAM_CONCEPTS_MAX_COUNT,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'title', 'prerequisites'],
          properties: {
            id: {
              type: 'string',
              minLength: 1,
              maxLength: PROGRAM_CONCEPT_ID_MAX_LENGTH,
            },
            title: {
              type: 'string',
              minLength: 1,
              maxLength: PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
            },
            description: {
              type: 'string',
              maxLength: PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
            },
            topic: {
              type: 'string',
              minLength: 1,
              maxLength: PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
            },
            prerequisites: {
              type: 'array',
              maxItems: PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
              items: {
                type: 'string',
                minLength: 1,
                maxLength: PROGRAM_CONCEPT_ID_MAX_LENGTH,
              },
            },
          },
        },
      },
    },
  };
}
