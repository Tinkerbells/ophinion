// Zero-dependency program document contract. Types, bounds and diagnostic codes are shared by the
// daemon, the CLI and the program authoring documentation.

export const PROGRAM_SCHEMA_VERSION = 1 as const;

export const PROGRAM_CONCEPT_ID_MAX_LENGTH = 128;
export const PROGRAM_CONCEPT_TITLE_MAX_LENGTH = 256;
export const PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH = 4096;
export const PROGRAM_CONCEPT_TOPIC_MAX_LENGTH = 64;
export const PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT = 128;

export const PROGRAM_CONCEPTS_MAX_COUNT = 512;
export const PROGRAM_DOCUMENT_MAX_BYTES = 512 * 1024;

export const PROGRAM_DEFAULT_TOPIC = 'general';
export const PROGRAM_ID_MAX_LENGTH = 64;
export const PROGRAM_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const PROGRAM_DEFAULT_EXPORT_ID = 'exported-graph';

export const PROGRAM_DOCUMENT_KEYS = ['schemaVersion', 'program', 'concepts'] as const;
export const PROGRAM_CONCEPT_KEYS = [
  'id',
  'title',
  'description',
  'topic',
  'prerequisites',
] as const;

/**
 * Field names that represent learning evidence or derived plan state. Program documents never
 * author these; matching keys are rejected with a dedicated diagnostic code.
 */
export const PROGRAM_EVIDENCE_FIELDS = [
  'attempts',
  'attempt',
  'attemptCount',
  'attemptId',
  'lastAttemptAt',
  'lastOutcome',
  'mastery',
  'masterySource',
  'stage',
  'intervalDays',
  'dueAt',
  'needsReexplanation',
  'diagnosticMastered',
  'lastDiagnosticOutcome',
  'evidence',
  'schedule',
  'schedules',
  'reviewSchedule',
  'nextReviewAt',
  'reviewedAt',
  'plan',
  'plans',
  'planItem',
  'planItems',
] as const;

const evidenceFieldSet = new Set<string>(PROGRAM_EVIDENCE_FIELDS);

export function isProgramEvidenceField(name: string): boolean {
  return evidenceFieldSet.has(name);
}

export const PROGRAM_DIAGNOSTIC_CODES = {
  invalidDocument: 'program.invalid_document',
  invalidJson: 'program.invalid_json',
  oversize: 'program.oversize',
  tooManyConcepts: 'program.too_many_concepts',
  unsupportedSchemaVersion: 'program.unsupported_schema_version',
  missingField: 'program.missing_field',
  unknownField: 'program.unknown_field',
  evidenceNotAllowed: 'program.evidence_not_allowed',
  invalidType: 'program.invalid_type',
  blankField: 'program.blank_field',
  invalidProgramId: 'program.invalid_program_id',
  invalidConceptId: 'program.invalid_concept_id',
  invalidPrerequisiteId: 'program.invalid_prerequisite_id',
  fieldTooLong: 'program.field_too_long',
  duplicateConceptId: 'program.duplicate_concept_id',
  duplicatePrerequisite: 'program.duplicate_prerequisite',
  tooManyPrerequisites: 'program.too_many_prerequisites',
  unresolvedPrerequisite: 'program.unresolved_prerequisite',
  selfPrerequisite: 'program.self_prerequisite',
  prerequisiteCycle: 'program.prerequisite_cycle',
} as const;

export type ProgramDiagnosticCode =
  (typeof PROGRAM_DIAGNOSTIC_CODES)[keyof typeof PROGRAM_DIAGNOSTIC_CODES];

export interface ProgramConceptInput {
  id: string;
  title: string;
  description?: string;
  topic?: string;
  prerequisites?: string[];
}

/** Normalized concept as stored in a validated program document (topic defaulted, prerequisites set). */
export interface ProgramConcept {
  id: string;
  title: string;
  description?: string;
  topic: string;
  prerequisites: string[];
}

export interface ProgramDocumentInput {
  schemaVersion: typeof PROGRAM_SCHEMA_VERSION;
  program: string;
  concepts: ProgramConceptInput[];
}

export interface ProgramDocument {
  schemaVersion: typeof PROGRAM_SCHEMA_VERSION;
  program: string;
  concepts: ProgramConcept[];
}

export interface ProgramDiagnostic {
  code: ProgramDiagnosticCode;
  message: string;
  /** Dot/bracket document location such as `concepts[2].prerequisites[0]`. */
  path: string;
  conceptId?: string;
}

export type ProgramValidationResult =
  | { ok: true; document: ProgramDocument; errors: ProgramDiagnostic[] }
  | { ok: false; errors: ProgramDiagnostic[] };

export const PROGRAM_CONCEPT_STATUSES = ['created', 'updated', 'unchanged'] as const;
export type ProgramConceptStatus = (typeof PROGRAM_CONCEPT_STATUSES)[number];

/** Minimal concept shape needed to compare a program with the live concept graph. */
export interface ProgramGraphConcept {
  id: string;
  title: string;
  description?: string;
  topic: string;
  prerequisites: readonly string[];
}

export interface ProgramGraph {
  concepts: readonly ProgramGraphConcept[];
}

export type ProgramGraphInput = ProgramGraph | readonly ProgramGraphConcept[];

export interface ProgramFieldChange<T> {
  from: T;
  to: T;
}

export interface ProgramConceptFieldChanges {
  title?: ProgramFieldChange<string>;
  description?: ProgramFieldChange<string | null>;
  topic?: ProgramFieldChange<string>;
}

export interface ProgramPrerequisiteChanges {
  added: string[];
  removed: string[];
}

export interface ProgramConceptDiff {
  id: string;
  status: ProgramConceptStatus;
  fields: ProgramConceptFieldChanges;
  prerequisites: ProgramPrerequisiteChanges;
}

export interface ProgramDiffSummary {
  created: number;
  updated: number;
  unchanged: number;
  prerequisitesChanged: number;
}

export interface ProgramDiff {
  /** One entry per document concept, sorted by concept id. */
  concepts: ProgramConceptDiff[];
  created: string[];
  updated: string[];
  unchanged: string[];
  /** Document concept ids whose prerequisite set differs from the graph (created included). */
  prerequisitesChanged: string[];
  summary: ProgramDiffSummary;
}

export interface BuildProgramOptions {
  /** Program identifier recorded in the exported document. Defaults to `exported-graph`. */
  program?: string;
}

export interface SerializeProgramOptions {
  /** Pretty-print with two-space indentation and a trailing newline. Defaults to true. */
  pretty?: boolean;
}

export interface ValidateProgramOptions {
  /** UTF-8 byte length of the original source when the caller already has the raw bytes. */
  byteLength?: number;
}
