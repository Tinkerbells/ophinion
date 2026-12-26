import {
  PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
  PROGRAM_CONCEPT_ID_MAX_LENGTH,
  PROGRAM_CONCEPT_KEYS,
  PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT,
  PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
  PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
  PROGRAM_CONCEPTS_MAX_COUNT,
  PROGRAM_DEFAULT_TOPIC,
  PROGRAM_DIAGNOSTIC_CODES,
  PROGRAM_DOCUMENT_KEYS,
  PROGRAM_DOCUMENT_MAX_BYTES,
  PROGRAM_ID_MAX_LENGTH,
  PROGRAM_ID_PATTERN,
  PROGRAM_SCHEMA_VERSION,
  isProgramEvidenceField,
  type ProgramConcept,
  type ProgramDiagnostic,
  type ProgramDiagnosticCode,
  type ProgramValidationResult,
  type ValidateProgramOptions,
} from './descriptor.js';

const encoder = new TextEncoder();
const documentKeySet = new Set<string>(PROGRAM_DOCUMENT_KEYS);
const conceptKeySet = new Set<string>(PROGRAM_CONCEPT_KEYS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function diagnostic(
  code: ProgramDiagnosticCode,
  path: string,
  message: string,
  conceptId?: string,
): ProgramDiagnostic {
  return conceptId === undefined ? { code, path, message } : { code, path, message, conceptId };
}

function failure(
  code: ProgramDiagnosticCode,
  path: string,
  message: string,
): ProgramValidationResult {
  return { ok: false, errors: [diagnostic(code, path, message)] };
}

function validateUnknownFields(
  object: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  basePath: string,
  errors: ProgramDiagnostic[],
  conceptId?: string,
): void {
  for (const key of Object.keys(object).sort(compareStrings)) {
    if (allowed.has(key)) continue;
    const path = basePath.length === 0 ? key : `${basePath}.${key}`;
    if (isProgramEvidenceField(key)) {
      errors.push(
        diagnostic(
          PROGRAM_DIAGNOSTIC_CODES.evidenceNotAllowed,
          path,
          `Field "${key}" is learning evidence and cannot be authored by a program document`,
          conceptId,
        ),
      );
    } else {
      errors.push(
        diagnostic(
          PROGRAM_DIAGNOSTIC_CODES.unknownField,
          path,
          `Unknown field "${key}"`,
          conceptId,
        ),
      );
    }
  }
}

function validateStringField(
  value: unknown,
  options: {
    path: string;
    field: string;
    maxLength: number;
    required: boolean;
    allowEmpty: boolean;
    conceptId?: string;
    errors: ProgramDiagnostic[];
  },
): string | undefined {
  const { path, field, maxLength, required, allowEmpty, conceptId, errors } = options;
  if (value === undefined) {
    if (required) {
      errors.push(
        diagnostic(
          PROGRAM_DIAGNOSTIC_CODES.missingField,
          path,
          `Missing required field "${field}"`,
          conceptId,
        ),
      );
    }
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidType,
        path,
        `Field "${field}" must be a string`,
        conceptId,
      ),
    );
    return undefined;
  }
  if (!allowEmpty && value.trim().length === 0) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.blankField,
        path,
        `Field "${field}" must not be blank`,
        conceptId,
      ),
    );
    return undefined;
  }
  if (value.length > maxLength) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
        path,
        `Field "${field}" must be at most ${maxLength} characters`,
        conceptId,
      ),
    );
    return undefined;
  }
  return value;
}

function validateConceptId(
  value: unknown,
  basePath: string,
  rawId: string | undefined,
  errors: ProgramDiagnostic[],
): string | undefined {
  const path = `${basePath}.id`;
  if (value === undefined) {
    errors.push(
      diagnostic(PROGRAM_DIAGNOSTIC_CODES.missingField, path, 'Missing required field "id"'),
    );
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push(
      diagnostic(PROGRAM_DIAGNOSTIC_CODES.invalidType, path, 'Field "id" must be a string', rawId),
    );
    return undefined;
  }
  if (value.trim().length === 0) {
    errors.push(
      diagnostic(PROGRAM_DIAGNOSTIC_CODES.blankField, path, 'Field "id" must not be blank'),
    );
    return undefined;
  }
  if (value.length > PROGRAM_CONCEPT_ID_MAX_LENGTH) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
        path,
        `Field "id" must be at most ${PROGRAM_CONCEPT_ID_MAX_LENGTH} characters`,
        rawId,
      ),
    );
    return undefined;
  }
  if (hasControlCharacter(value)) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidConceptId,
        path,
        'Concept id must not contain control characters',
        rawId,
      ),
    );
    return undefined;
  }
  return value;
}

function validatePrerequisiteValue(
  value: unknown,
  path: string,
  conceptId: string | undefined,
  errors: ProgramDiagnostic[],
): string | undefined {
  if (typeof value !== 'string') {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidType,
        path,
        'Prerequisite identifier must be a string',
        conceptId,
      ),
    );
    return undefined;
  }
  if (value.trim().length === 0) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.blankField,
        path,
        'Prerequisite identifier must not be blank',
        conceptId,
      ),
    );
    return undefined;
  }
  if (value.length > PROGRAM_CONCEPT_ID_MAX_LENGTH) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.fieldTooLong,
        path,
        `Prerequisite identifier must be at most ${PROGRAM_CONCEPT_ID_MAX_LENGTH} characters`,
        conceptId,
      ),
    );
    return undefined;
  }
  if (hasControlCharacter(value)) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidPrerequisiteId,
        path,
        'Prerequisite identifier must not contain control characters',
        conceptId,
      ),
    );
    return undefined;
  }
  return value;
}

function collectPrerequisiteEntries(
  value: unknown,
  basePath: string,
  conceptId: string | undefined,
  errors: ProgramDiagnostic[],
): Array<{ value: string; index: number }> {
  const entries: Array<{ value: string; index: number }> = [];
  if (value === undefined) return entries;
  if (!Array.isArray(value)) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidType,
        `${basePath}.prerequisites`,
        'Field "prerequisites" must be an array',
        conceptId,
      ),
    );
    return entries;
  }
  if (value.length > PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.tooManyPrerequisites,
        `${basePath}.prerequisites`,
        `A concept may list at most ${PROGRAM_CONCEPT_PREREQUISITES_MAX_COUNT} prerequisites`,
        conceptId,
      ),
    );
  }
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const path = `${basePath}.prerequisites[${index}]`;
    const prerequisite = validatePrerequisiteValue(value[index], path, conceptId, errors);
    if (prerequisite === undefined) continue;
    if (seen.has(prerequisite)) {
      errors.push(
        diagnostic(
          PROGRAM_DIAGNOSTIC_CODES.duplicatePrerequisite,
          path,
          `Prerequisite "${prerequisite}" is listed more than once`,
          conceptId,
        ),
      );
      continue;
    }
    seen.add(prerequisite);
    entries.push({ value: prerequisite, index });
  }
  return entries;
}

interface ConceptCandidate {
  index: number;
  id: string | undefined;
  validId: string | undefined;
  normalized: ProgramConcept | undefined;
  prerequisiteEntries: Array<{ value: string; index: number }>;
}

function validateConcept(
  input: unknown,
  index: number,
  errors: ProgramDiagnostic[],
): ConceptCandidate {
  const basePath = `concepts[${index}]`;
  if (!isPlainObject(input)) {
    errors.push(
      diagnostic(PROGRAM_DIAGNOSTIC_CODES.invalidType, basePath, 'Concept must be an object'),
    );
    return {
      index,
      id: undefined,
      validId: undefined,
      normalized: undefined,
      prerequisiteEntries: [],
    };
  }

  const rawId = typeof input.id === 'string' && input.id.trim().length > 0 ? input.id : undefined;
  validateUnknownFields(input, conceptKeySet, basePath, errors, rawId);
  const id = validateConceptId(input.id, basePath, rawId, errors);
  const conceptId = id ?? rawId;

  const title = validateStringField(input.title, {
    path: `${basePath}.title`,
    field: 'title',
    maxLength: PROGRAM_CONCEPT_TITLE_MAX_LENGTH,
    required: true,
    allowEmpty: false,
    conceptId,
    errors,
  });
  const description = validateStringField(input.description, {
    path: `${basePath}.description`,
    field: 'description',
    maxLength: PROGRAM_CONCEPT_DESCRIPTION_MAX_LENGTH,
    required: false,
    allowEmpty: true,
    conceptId,
    errors,
  });
  const topic = validateStringField(input.topic, {
    path: `${basePath}.topic`,
    field: 'topic',
    maxLength: PROGRAM_CONCEPT_TOPIC_MAX_LENGTH,
    required: false,
    allowEmpty: false,
    conceptId,
    errors,
  });
  const prerequisiteEntries = collectPrerequisiteEntries(
    input.prerequisites,
    basePath,
    conceptId,
    errors,
  );

  const normalized =
    id !== undefined && title !== undefined
      ? {
          id,
          title,
          ...(description !== undefined ? { description } : {}),
          topic: topic ?? PROGRAM_DEFAULT_TOPIC,
          prerequisites: prerequisiteEntries.map((entry) => entry.value),
        }
      : undefined;

  return { index, id: conceptId, validId: id, normalized, prerequisiteEntries };
}

function reportResolutionErrors(
  candidates: readonly ConceptCandidate[],
  conceptsById: ReadonlyMap<string, ConceptCandidate>,
  errors: ProgramDiagnostic[],
): void {
  for (const candidate of candidates) {
    if (candidate.validId === undefined) continue;
    for (const entry of candidate.prerequisiteEntries) {
      const path = `concepts[${candidate.index}].prerequisites[${entry.index}]`;
      if (entry.value === candidate.validId) {
        errors.push(
          diagnostic(
            PROGRAM_DIAGNOSTIC_CODES.selfPrerequisite,
            path,
            `Concept "${candidate.validId}" cannot be its own prerequisite`,
            candidate.validId,
          ),
        );
      } else if (!conceptsById.has(entry.value)) {
        errors.push(
          diagnostic(
            PROGRAM_DIAGNOSTIC_CODES.unresolvedPrerequisite,
            path,
            `Prerequisite "${entry.value}" is not defined in the document`,
            candidate.validId,
          ),
        );
      }
    }
  }
}

interface CycleWalk {
  conceptsById: ReadonlyMap<string, ConceptCandidate>;
  state: Map<string, 'visiting' | 'visited'>;
  stack: string[];
  errors: ProgramDiagnostic[];
}

function reportCycleEdge(
  walk: CycleWalk,
  conceptId: string,
  dependencyId: string,
  candidate: ConceptCandidate | undefined,
  entryIndex: number,
): void {
  const cycleStart = walk.stack.indexOf(dependencyId);
  const cycle = [...walk.stack.slice(cycleStart), dependencyId].join(' -> ');
  const path = `concepts[${candidate?.index ?? 0}].prerequisites[${entryIndex}]`;
  walk.errors.push(
    diagnostic(
      PROGRAM_DIAGNOSTIC_CODES.prerequisiteCycle,
      path,
      `Prerequisite cycle detected: ${cycle}`,
      conceptId,
    ),
  );
}

function visitPrerequisiteCycles(walk: CycleWalk, conceptId: string): void {
  walk.state.set(conceptId, 'visiting');
  walk.stack.push(conceptId);
  const candidate = walk.conceptsById.get(conceptId);
  const entries = [...(candidate?.prerequisiteEntries ?? [])].sort((left, right) =>
    compareStrings(left.value, right.value),
  );
  for (const entry of entries) {
    if (entry.value === conceptId || !walk.conceptsById.has(entry.value)) continue;
    const dependencyState = walk.state.get(entry.value);
    if (dependencyState === 'visiting') {
      reportCycleEdge(walk, conceptId, entry.value, candidate, entry.index);
    } else if (dependencyState === undefined) {
      visitPrerequisiteCycles(walk, entry.value);
    }
  }
  walk.stack.pop();
  walk.state.set(conceptId, 'visited');
}

function reportPrerequisiteGraphErrors(
  candidates: readonly ConceptCandidate[],
  errors: ProgramDiagnostic[],
): void {
  const conceptsById = new Map<string, ConceptCandidate>();
  for (const candidate of candidates) {
    if (candidate.validId === undefined) continue;
    if (!conceptsById.has(candidate.validId)) conceptsById.set(candidate.validId, candidate);
  }

  reportResolutionErrors(candidates, conceptsById, errors);

  const walk: CycleWalk = { conceptsById, state: new Map(), stack: [], errors };
  for (const id of [...conceptsById.keys()].sort(compareStrings)) {
    if (walk.state.get(id) === undefined) visitPrerequisiteCycles(walk, id);
  }
}

function measureBytes(input: unknown): number | null {
  try {
    const serialized = JSON.stringify(input);
    if (serialized === undefined) return null;
    return encoder.encode(serialized).byteLength;
  } catch {
    return null;
  }
}

function validateSchemaVersion(input: Record<string, unknown>, errors: ProgramDiagnostic[]): void {
  if (input.schemaVersion === undefined) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.missingField,
        'schemaVersion',
        'Missing required field "schemaVersion"',
      ),
    );
  } else if (input.schemaVersion !== PROGRAM_SCHEMA_VERSION) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.unsupportedSchemaVersion,
        'schemaVersion',
        `Unsupported schema version; expected ${PROGRAM_SCHEMA_VERSION}`,
      ),
    );
  }
}

function validateProgramIdentifier(
  input: Record<string, unknown>,
  errors: ProgramDiagnostic[],
): string | undefined {
  const value = input.program;
  if (value === undefined) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.missingField,
        'program',
        'Missing required field "program"',
      ),
    );
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidType,
        'program',
        'Field "program" must be a string',
      ),
    );
    return undefined;
  }
  if (value.trim().length === 0) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.blankField,
        'program',
        'Field "program" must not be blank',
      ),
    );
    return undefined;
  }
  if (value.length > PROGRAM_ID_MAX_LENGTH || !PROGRAM_ID_PATTERN.test(value)) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidProgramId,
        'program',
        'Program identifier must match ^[a-z][a-z0-9-]{0,63}$',
      ),
    );
    return undefined;
  }
  return value;
}

function collectConcepts(value: unknown, errors: ProgramDiagnostic[]): ProgramConcept[] {
  if (value === undefined) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.missingField,
        'concepts',
        'Missing required field "concepts"',
      ),
    );
    return [];
  }
  if (!Array.isArray(value)) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.invalidType,
        'concepts',
        'Field "concepts" must be an array',
      ),
    );
    return [];
  }
  if (value.length > PROGRAM_CONCEPTS_MAX_COUNT) {
    errors.push(
      diagnostic(
        PROGRAM_DIAGNOSTIC_CODES.tooManyConcepts,
        'concepts',
        `A program document may contain at most ${PROGRAM_CONCEPTS_MAX_COUNT} concepts`,
      ),
    );
  }

  const candidates: ConceptCandidate[] = [];
  const seenIds = new Set<string>();
  const limit = Math.min(value.length, PROGRAM_CONCEPTS_MAX_COUNT);
  for (let index = 0; index < limit; index += 1) {
    const candidate = validateConcept(value[index], index, errors);
    candidates.push(candidate);
    if (candidate.validId === undefined) continue;
    if (seenIds.has(candidate.validId)) {
      errors.push(
        diagnostic(
          PROGRAM_DIAGNOSTIC_CODES.duplicateConceptId,
          `concepts[${index}].id`,
          `Duplicate concept identifier "${candidate.validId}"`,
          candidate.validId,
        ),
      );
    } else {
      seenIds.add(candidate.validId);
    }
  }
  reportPrerequisiteGraphErrors(candidates, errors);
  return candidates
    .map((candidate) => candidate.normalized)
    .filter((concept): concept is ProgramConcept => concept !== undefined);
}

/**
 * Strictly validate an unknown value as a schema-version-1 program document. Unknown fields and
 * evidence-shaped fields are rejected; valid input is returned normalized (default topic and
 * prerequisites). Oversize input is rejected before any field inspection.
 */
export function validateProgramDocument(
  input: unknown,
  options: ValidateProgramOptions = {},
): ProgramValidationResult {
  const byteLength = options.byteLength ?? measureBytes(input);
  if (byteLength !== null && byteLength > PROGRAM_DOCUMENT_MAX_BYTES) {
    return failure(
      PROGRAM_DIAGNOSTIC_CODES.oversize,
      '$',
      `Program document must be at most ${PROGRAM_DOCUMENT_MAX_BYTES} bytes, received ${byteLength}`,
    );
  }
  if (options.byteLength === undefined && byteLength === null) {
    return failure(
      PROGRAM_DIAGNOSTIC_CODES.invalidDocument,
      '$',
      'Program document must be serializable JSON',
    );
  }
  if (!isPlainObject(input)) {
    return failure(
      PROGRAM_DIAGNOSTIC_CODES.invalidDocument,
      '$',
      'Program document must be a JSON object',
    );
  }

  const errors: ProgramDiagnostic[] = [];
  validateUnknownFields(input, documentKeySet, '', errors);
  validateSchemaVersion(input, errors);
  const program = validateProgramIdentifier(input, errors);
  const concepts = collectConcepts(input.concepts, errors);

  if (errors.length > 0 || program === undefined) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    document: { schemaVersion: PROGRAM_SCHEMA_VERSION, program, concepts },
    errors: [],
  };
}

/**
 * Parse raw JSON text or UTF-8 bytes and validate the resulting document. Byte limits are checked
 * against the source bytes before JSON parsing.
 */
export function parseProgramDocument(source: string | Uint8Array): ProgramValidationResult {
  const bytes = typeof source === 'string' ? encoder.encode(source) : source;
  if (bytes.byteLength > PROGRAM_DOCUMENT_MAX_BYTES) {
    return failure(
      PROGRAM_DIAGNOSTIC_CODES.oversize,
      '$',
      `Program document must be at most ${PROGRAM_DOCUMENT_MAX_BYTES} bytes, received ${bytes.byteLength}`,
    );
  }
  const text = typeof source === 'string' ? source : new TextDecoder().decode(source);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return failure(PROGRAM_DIAGNOSTIC_CODES.invalidJson, '$', 'Program document is not valid JSON');
  }
  return validateProgramDocument(parsed, { byteLength: bytes.byteLength });
}
