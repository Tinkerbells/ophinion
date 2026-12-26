import {
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_DEFAULT_EXPORT_ID,
  PROGRAM_DEFAULT_TOPIC,
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  PROGRAM_SCHEMA_VERSION,
  type BuildProgramOptions,
  type ProgramConcept,
  type ProgramDocument,
  type ProgramGraphConcept,
  type ProgramGraphInput,
  type SerializeProgramOptions,
} from './descriptor.js';
import { sha256Hex } from './sha256.js';

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function graphConceptsOf(graph: ProgramGraphInput): readonly ProgramGraphConcept[] {
  return 'concepts' in graph ? graph.concepts : graph;
}

function canonicalConcepts(concepts: readonly ProgramConcept[]): ProgramConcept[] {
  return [...concepts]
    .sort((left, right) => compareStrings(left.id, right.id))
    .map((concept) => ({
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic.length > 0 ? concept.topic : PROGRAM_DEFAULT_TOPIC,
      prerequisites: [...new Set(concept.prerequisites)].sort(compareStrings),
    }));
}

/**
 * Build a deterministic, valid program document from the current concept graph. Concepts are
 * sorted by id and prerequisite lists are sorted lexicographically; evidence and plan state are
 * never included.
 */
export function buildProgramDocument(
  graph: ProgramGraphInput,
  options: BuildProgramOptions = {},
): ProgramDocument {
  const program = options.program ?? PROGRAM_DEFAULT_EXPORT_ID;
  if (!PROGRAM_ID_PATTERN.test(program) || program.length > PROGRAM_ID_MAX_LENGTH) {
    throw new RangeError('Program identifier must match ^[a-z][a-z0-9-]{0,63}$');
  }
  const sourceConcepts = graphConceptsOf(graph);
  if (sourceConcepts.length > PROGRAM_CONCEPTS_MAX_COUNT) {
    throw new RangeError(
      `A program document may contain at most ${PROGRAM_CONCEPTS_MAX_COUNT} concepts`,
    );
  }
  const concepts = canonicalConcepts(
    sourceConcepts.map((concept) => ({
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: [...concept.prerequisites],
    })),
  );
  return {
    schemaVersion: PROGRAM_SCHEMA_VERSION,
    program,
    concepts,
  };
}

/**
 * Serialize a validated program document with fixed field and array ordering. Pretty output uses
 * two-space indentation and a trailing newline; compact output is the canonical form used for
 * digesting.
 */
export function serializeProgramDocument(
  document: ProgramDocument,
  options: SerializeProgramOptions = {},
): string {
  const concepts = canonicalConcepts(document.concepts);
  const ordered = {
    schemaVersion: document.schemaVersion,
    program: document.program,
    concepts: concepts.map((concept) => ({
      id: concept.id,
      title: concept.title,
      ...(concept.description !== undefined ? { description: concept.description } : {}),
      topic: concept.topic,
      prerequisites: concept.prerequisites,
    })),
  };
  const pretty = options.pretty ?? true;
  return pretty ? `${JSON.stringify(ordered, null, 2)}\n` : JSON.stringify(ordered);
}

/** SHA-256 hex digest of the canonical compact serialization of a program document. */
export function programDocumentDigest(document: ProgramDocument): string {
  return sha256Hex(serializeProgramDocument(document, { pretty: false }));
}
