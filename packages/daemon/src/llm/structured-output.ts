import { Ajv, type ValidateFunction } from 'ajv';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  LLM_JSON_MAX_DEPTH,
  LLM_MAX_JSON_SCHEMA_NODES,
  LLM_TASK_RESULT_MAX_LENGTH,
  type JsonSchema,
  type JsonValue,
  type LlmErrorEnvelope,
  type ProviderCapabilities,
} from '@ophinion/protocol/llm/descriptor';

export const STRUCTURED_OUTPUT_MAX_SCHEMA_BYTES = 64 * 1024;
export const STRUCTURED_OUTPUT_MAX_REPAIR_ATTEMPTS = 8;
export const DEFAULT_STRUCTURED_OUTPUT_REPAIR_ATTEMPTS = 2;
export const STRUCTURED_OUTPUT_MAX_REPAIR_PROMPT_CHARS = 8_000;
export const STRUCTURED_OUTPUT_MAX_ERRORS = 8;
export const STRUCTURED_OUTPUT_MAX_ERROR_CHARS = 256;

const ALLOWED_TYPES = [
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
] as const;
const ALLOWED_KEYWORDS = [
  '$schema',
  'title',
  'description',
  'default',
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
] as const;

export interface SchemaLimits {
  maxDepth?: number;
  maxNodes?: number;
  maxBytes?: number;
}

export interface SchemaValidationError {
  ok: false;
  error: LlmErrorEnvelope;
}

export type SchemaValidationResult = { ok: true } | SchemaValidationError;

export type StructuredOutputMode = 'json-schema' | 'json-object' | 'tool' | 'prompt';

export interface StructuredValidationSuccess {
  ok: true;
  value: JsonValue;
}

export interface StructuredValidationFailure {
  ok: false;
  errors: string[];
  error: LlmErrorEnvelope;
}

export type StructuredValidationResult = StructuredValidationSuccess | StructuredValidationFailure;

export interface CompiledStructuredSchema {
  readonly schema: JsonSchema;
  validateValue(value: unknown): StructuredValidationResult;
  validateText(text: string, maxChars?: number): StructuredValidationResult;
}

export type SchemaCompileResult =
  { ok: true; schema: CompiledStructuredSchema } | SchemaValidationError;

export interface StructuredOutputValidatorOptions {
  limits?: SchemaLimits;
}

export interface StructuredRepairBudget {
  checkDeadline(): LlmErrorEnvelope | null;
}

export interface StructuredOutputSessionOptions {
  schema: JsonSchema;
  limits?: SchemaLimits;
  maxRepairAttempts?: number;
  maxRepairPromptChars?: number;
  deadlineMs?: number;
  clock?: () => number;
  budget?: StructuredRepairBudget;
  canRepair?: () => boolean;
  /** Returns the concrete budget error when a repair cannot start; preserved verbatim. */
  repairBudgetError?: () => LlmErrorEnvelope | null;
}

export interface StructuredRepairGenerateInput {
  attempt: number;
  errors: string[];
  previousOutput: string;
  prompt: string;
}

export type StructuredRepairGenerator = (
  input: StructuredRepairGenerateInput,
) => Promise<string | JsonValue>;

export interface StructuredOutputRepairSuccess {
  ok: true;
  value: JsonValue;
  repairsUsed: number;
}

export interface StructuredOutputRepairFailure {
  ok: false;
  error: LlmErrorEnvelope;
  errors: string[];
  repairsUsed: number;
}

export type StructuredOutputRepairResult =
  StructuredOutputRepairSuccess | StructuredOutputRepairFailure;

export interface StructuredOutputSelectionInput {
  providerType: string;
  capabilities?: Pick<ProviderCapabilities, 'structuredOutput'>;
  model?: { supportsStructuredOutput?: boolean };
  schema?: JsonSchema;
  schemaLimits?: SchemaLimits;
}

export type StructuredOutputSelection =
  | { supported: true; mode: StructuredOutputMode }
  | {
      supported: false;
      reason: 'invalid_schema' | 'provider_unsupported';
      error?: LlmErrorEnvelope;
    };

const STRUCTURED_OUTPUT_MODE_BY_PROVIDER: Record<string, StructuredOutputMode> = {
  'openai-compatible': 'json-schema',
  anthropic: 'tool',
  ollama: 'json-schema',
  'claude-code': 'prompt',
  codex: 'prompt',
  omp: 'prompt',
  pi: 'prompt',
  acp: 'prompt',
};

interface AjvErrorLike {
  instancePath?: string;
  message?: string;
  keyword?: string;
}

function schemaError(
  message: string,
  details?: Record<string, string | number>,
): SchemaValidationError {
  return {
    ok: false,
    error: createLlmErrorEnvelope({
      code: 'invalid_request',
      message,
      retryable: false,
      ...(details ? { details } : {}),
    }),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isAllowedType(value: unknown): value is string {
  return typeof value === 'string' && (ALLOWED_TYPES as readonly string[]).includes(value);
}

function isAllowedKeyword(keyword: string): boolean {
  return (ALLOWED_KEYWORDS as readonly string[]).includes(keyword);
}

function childrenOf(entry: unknown): unknown[] | null {
  if (Array.isArray(entry)) return entry;
  if (isObject(entry)) return Object.values(entry);
  return null;
}

function isJsonPrimitive(entry: unknown): boolean {
  if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return true;
  return typeof entry === 'number' && Number.isFinite(entry);
}

function validateJsonSafety(value: unknown, maxDepth: number): SchemaValidationError | null {
  let nodes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    const { value: entry, depth } = current;
    if (depth > maxDepth) return schemaError(`Schema exceeds maximum depth ${maxDepth}`);
    nodes += 1;
    if (nodes > 1_000_000) return schemaError('Schema is too large');
    if (isJsonPrimitive(entry)) continue;
    if (typeof entry === 'number') return schemaError('Schema contains a non-finite number');
    const children = childrenOf(entry);
    if (!children) return schemaError('Schema contains a non-JSON value');
    for (const item of children) stack.push({ value: item, depth: depth + 1 });
  }
  return null;
}

function countSchemaNodes(schema: object, maxNodes: number): SchemaValidationError | null {
  let nodes = 0;
  const stack: unknown[] = [schema];
  while (stack.length > 0) {
    const current = stack.pop();
    nodes += 1;
    if (nodes > maxNodes) {
      return schemaError('Response schema exceeds the node limit', { limit: maxNodes });
    }
    for (const child of childrenOf(current) ?? []) stack.push(child);
  }
  return null;
}

function measureSchema(
  schema: unknown,
  limits: Required<SchemaLimits>,
): SchemaValidationError | null {
  if (!isObject(schema)) return schemaError('Response schema must be a JSON object');
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return schemaError('Response schema is not serializable JSON');
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > limits.maxBytes) {
    return schemaError('Response schema exceeds the byte limit', {
      bytes,
      limit: limits.maxBytes,
    });
  }
  const safety = validateJsonSafety(schema, limits.maxDepth);
  if (safety) return safety;
  return countSchemaNodes(schema, limits.maxNodes);
}

function validateAllowedKeywords(
  node: Record<string, unknown>,
  path: string,
): SchemaValidationError | null {
  for (const key of Object.keys(node)) {
    if (!isAllowedKeyword(key)) {
      return schemaError(`Unsupported JSON Schema keyword at ${path}: ${key}`);
    }
  }
  return null;
}

function validateTypeKeyword(type: unknown, path: string): SchemaValidationError | null {
  if (type === undefined) return null;
  if (Array.isArray(type)) {
    if (type.length === 0 || !type.every(isAllowedType)) {
      return schemaError(`Schema type at ${path} is invalid or unsupported`);
    }
    if (new Set(type).size !== type.length) {
      return schemaError(`Schema type at ${path} contains duplicates`);
    }
    return null;
  }
  if (!isAllowedType(type)) {
    return schemaError(`Schema type at ${path} is invalid or unsupported`);
  }
  return null;
}

function validatePropertiesKeyword(
  properties: unknown,
  path: string,
): SchemaValidationError | null {
  if (properties === undefined) return null;
  if (!isObject(properties)) {
    return schemaError(`Schema properties at ${path} must be an object`);
  }
  for (const [name, child] of Object.entries(properties)) {
    const error = validateSchemaNode(child, `${path}.properties.${name}`);
    if (error) return error;
  }
  return null;
}

function validateAdditionalPropertiesKeyword(
  additionalProperties: unknown,
  path: string,
): SchemaValidationError | null {
  if (additionalProperties === undefined || typeof additionalProperties === 'boolean') {
    return null;
  }
  return validateSchemaNode(additionalProperties, `${path}.additionalProperties`);
}

function validateItemsKeyword(items: unknown, path: string): SchemaValidationError | null {
  if (items === undefined) return null;
  return validateSchemaNode(items, `${path}.items`);
}

function validateRequiredKeyword(required: unknown, path: string): SchemaValidationError | null {
  if (required === undefined) return null;
  if (
    !Array.isArray(required) ||
    !required.every((entry) => typeof entry === 'string' && entry.length > 0)
  ) {
    return schemaError(`Schema required at ${path} must be an array of non-empty strings`);
  }
  if (new Set(required).size !== required.length) {
    return schemaError(`Schema required at ${path} contains duplicates`);
  }
  return null;
}

function validateEnumKeyword(enumValues: unknown, path: string): SchemaValidationError | null {
  if (enumValues === undefined) return null;
  if (!Array.isArray(enumValues) || enumValues.length === 0) {
    return schemaError(`Schema enum at ${path} must be a non-empty array`);
  }
  return null;
}

function validateNumericKeywords(
  node: Record<string, unknown>,
  path: string,
): SchemaValidationError | null {
  for (const keyword of [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
  ] as const) {
    const value = node[keyword];
    if (value !== undefined && !isFiniteNonNegativeInteger(value)) {
      return schemaError(`Schema ${keyword} at ${path} must be a non-negative integer`);
    }
  }
  for (const keyword of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const) {
    const value = node[keyword];
    if (value !== undefined && !isFiniteNumber(value)) {
      return schemaError(`Schema ${keyword} at ${path} must be a finite number`);
    }
  }
  if (isFiniteNumber(node.minimum) && isFiniteNumber(node.maximum) && node.minimum > node.maximum) {
    return schemaError(`Schema minimum exceeds maximum at ${path}`);
  }
  return null;
}

function validatePatternKeyword(pattern: unknown, path: string): SchemaValidationError | null {
  if (pattern === undefined) return null;
  if (typeof pattern !== 'string') {
    return schemaError(`Schema pattern at ${path} must be a string`);
  }
  try {
    new RegExp(pattern);
  } catch {
    return schemaError(`Schema pattern at ${path} is not a valid regular expression`);
  }
  return null;
}

function validateAnnotationKeywords(
  node: Record<string, unknown>,
  path: string,
): SchemaValidationError | null {
  for (const keyword of ['$schema', 'title', 'description'] as const) {
    const value = node[keyword];
    if (value !== undefined && typeof value !== 'string') {
      return schemaError(`Schema ${keyword} at ${path} must be a string`);
    }
  }
  return null;
}

function validateSchemaNode(node: unknown, path: string): SchemaValidationError | null {
  if (!isObject(node)) return schemaError(`Schema at ${path} must be an object`);
  const checks = [
    validateAllowedKeywords(node, path),
    validateTypeKeyword(node.type, path),
    validatePropertiesKeyword(node.properties, path),
    validateAdditionalPropertiesKeyword(node.additionalProperties, path),
    validateItemsKeyword(node.items, path),
    validateRequiredKeyword(node.required, path),
    validateEnumKeyword(node.enum, path),
    validateNumericKeywords(node, path),
    validatePatternKeyword(node.pattern, path),
    validateAnnotationKeywords(node, path),
  ];
  for (const check of checks) {
    if (check) return check;
  }
  return null;
}

function resolveSchemaLimits(limits: SchemaLimits = {}): Required<SchemaLimits> {
  const maxDepth = limits.maxDepth ?? LLM_JSON_MAX_DEPTH;
  const maxNodes = limits.maxNodes ?? LLM_MAX_JSON_SCHEMA_NODES;
  const maxBytes = limits.maxBytes ?? STRUCTURED_OUTPUT_MAX_SCHEMA_BYTES;
  if (!Number.isInteger(maxDepth) || maxDepth < 1) {
    throw new RangeError('Structured output schema maxDepth must be a positive integer');
  }
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    throw new RangeError('Structured output schema maxNodes must be a positive integer');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError('Structured output schema maxBytes must be a positive integer');
  }
  return { maxDepth, maxNodes, maxBytes };
}

export function validateResponseSchema(
  schema: unknown,
  limits: SchemaLimits = {},
): SchemaValidationResult {
  const resolved = resolveSchemaLimits(limits);
  const measured = measureSchema(schema, resolved);
  if (measured) return measured;
  const keywordError = validateSchemaNode(schema, '$');
  if (keywordError) return keywordError;
  return { ok: true };
}

function isJsonValue(value: unknown, depth = 0, maxDepth = LLM_JSON_MAX_DEPTH): value is JsonValue {
  if (depth > maxDepth) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1, maxDepth));
  if (isObject(value)) {
    return Object.values(value).every((entry) => isJsonValue(entry, depth + 1, maxDepth));
  }
  return false;
}

function stripCodeFence(text: string): string {
  if (!text.startsWith('```')) return text;
  const firstNewline = text.indexOf('\n');
  if (firstNewline < 0) {
    if (text.endsWith('```') && text.length > 6) return text.slice(3, -3).trim();
    return text;
  }
  const opening = text.slice(3, firstNewline).trim().toLowerCase();
  if (opening.length > 0 && opening !== 'json') return text;
  if (!text.endsWith('```')) return text;
  return text.slice(firstNewline + 1, text.length - 3).trim();
}

export function parseStructuredJson(
  text: string,
  maxChars = LLM_TASK_RESULT_MAX_LENGTH,
): { ok: true; value: JsonValue } | { ok: false; errors: string[] } {
  if (text.length > maxChars) {
    return { ok: false, errors: ['output exceeds maximum length'] };
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, errors: ['output is empty'] };
  const candidate = stripCodeFence(trimmed);
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!isJsonValue(parsed)) return { ok: false, errors: ['output is not valid JSON'] };
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, errors: ['output is not valid JSON'] };
  }
}

function formatAjvErrors(errors: readonly AjvErrorLike[] | null | undefined): string[] {
  if (!errors || errors.length === 0) return ['output does not match the schema'];
  const formatted: string[] = [];
  for (const error of errors.slice(0, STRUCTURED_OUTPUT_MAX_ERRORS)) {
    const where = error.instancePath && error.instancePath.length > 0 ? error.instancePath : '/';
    const keyword = error.keyword ? `${error.keyword}: ` : '';
    const message = error.message ?? 'is invalid';
    let line = `${where} ${keyword}${message}`;
    if (line.length > STRUCTURED_OUTPUT_MAX_ERROR_CHARS) {
      line = line.slice(0, STRUCTURED_OUTPUT_MAX_ERROR_CHARS);
    }
    formatted.push(line);
  }
  return formatted;
}

export function invalidOutputError(reason: string, repairsUsed: number): LlmErrorEnvelope {
  return createLlmErrorEnvelope({
    code: 'llm_invalid_output',
    message: `Structured output did not match the requested schema (${reason})`,
    retryable: false,
    details: { reason, repairs: repairsUsed },
  });
}

export class StructuredOutputValidator {
  private readonly limits: Required<SchemaLimits>;
  private readonly ajv: Ajv;

  constructor(options: StructuredOutputValidatorOptions = {}) {
    this.limits = resolveSchemaLimits(options.limits);
    this.ajv = new Ajv({
      allErrors: true,
      strict: false,
      validateFormats: false,
      allowUnionTypes: true,
    });
  }

  validateSchema(schema: unknown): SchemaValidationResult {
    return validateResponseSchema(schema, this.limits);
  }

  compile(schema: unknown): SchemaCompileResult {
    const schemaValidation = this.validateSchema(schema);
    if (!schemaValidation.ok) return schemaValidation;
    let validate: ValidateFunction;
    try {
      validate = this.ajv.compile(schema as object);
    } catch {
      return schemaError('Response schema could not be compiled');
    }
    const compiled: CompiledStructuredSchema = {
      schema: schema as JsonSchema,
      validateValue: (value) => {
        if (!isJsonValue(value)) {
          return {
            ok: false,
            errors: ['output is not a valid JSON value'],
            error: invalidOutputError('invalid_json', 0),
          };
        }
        let valid: boolean;
        try {
          valid = Boolean(validate(value));
        } catch {
          return {
            ok: false,
            errors: ['output validation failed'],
            error: invalidOutputError('validation_error', 0),
          };
        }
        if (valid) return { ok: true, value };
        const errors = formatAjvErrors(validate.errors as AjvErrorLike[] | null | undefined);
        return {
          ok: false,
          errors,
          error: createLlmErrorEnvelope({
            code: 'llm_invalid_output',
            message: 'Structured output failed schema validation',
            retryable: false,
            details: { errorCount: errors.length },
          }),
        };
      },
      validateText: (text, maxChars = LLM_TASK_RESULT_MAX_LENGTH) => {
        const parsed = parseStructuredJson(text, maxChars);
        if (!parsed.ok) {
          return {
            ok: false,
            errors: parsed.errors,
            error: createLlmErrorEnvelope({
              code: 'llm_invalid_output',
              message: 'Structured output is not valid JSON',
              retryable: false,
            }),
          };
        }
        return compiled.validateValue(parsed.value);
      },
    };
    return { ok: true, schema: compiled };
  }

  validate(schema: unknown, value: unknown): StructuredValidationResult {
    const compiled = this.compile(schema);
    if (!compiled.ok) {
      return { ok: false, errors: [compiled.error.message], error: compiled.error };
    }
    return compiled.schema.validateValue(value);
  }

  validateText(
    schema: unknown,
    text: string,
    maxChars = LLM_TASK_RESULT_MAX_LENGTH,
  ): StructuredValidationResult {
    const compiled = this.compile(schema);
    if (!compiled.ok) {
      return { ok: false, errors: [compiled.error.message], error: compiled.error };
    }
    return compiled.schema.validateText(text, maxChars);
  }
}

export function buildRepairPrompt(input: {
  errors: readonly string[];
  previousOutput: string;
  maxChars?: number;
}): string {
  const maxChars = input.maxChars ?? STRUCTURED_OUTPUT_MAX_REPAIR_PROMPT_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 32) {
    throw new RangeError('Repair prompt maxChars must be an integer >= 32');
  }
  const header =
    'Return only corrected JSON matching the required JSON Schema. Fix these validation errors:\n';
  const errorLines = input.errors.slice(0, STRUCTURED_OUTPUT_MAX_ERRORS).map((error) => {
    const clean = error.replace(/\s+/g, ' ').trim();
    const clipped =
      clean.length > STRUCTURED_OUTPUT_MAX_ERROR_CHARS
        ? clean.slice(0, STRUCTURED_OUTPUT_MAX_ERROR_CHARS)
        : clean;
    return `- ${clipped.length > 0 ? clipped : 'output does not match the schema'}`;
  });
  const errorsBlock =
    errorLines.length > 0 ? errorLines.join('\n') : '- output does not match the schema';
  const separator = '\nPrevious output:\n';
  const fixedLength = header.length + errorsBlock.length + separator.length;
  const available = Math.max(0, maxChars - fixedLength);
  let previous = input.previousOutput;
  if (previous.length > available) {
    const marker = '...[truncated]';
    if (available > marker.length) {
      previous = `${previous.slice(0, available - marker.length)}${marker}`;
    } else {
      previous = previous.slice(0, available);
    }
  }
  const prompt = `${header}${errorsBlock}${separator}${previous}`;
  return prompt.length > maxChars ? prompt.slice(0, maxChars) : prompt;
}

export function supportsStructuredOutput(input: {
  capabilities?: Pick<ProviderCapabilities, 'structuredOutput'>;
  model?: { supportsStructuredOutput?: boolean };
}): boolean {
  if (input.model?.supportsStructuredOutput === false) return false;
  if (input.capabilities !== undefined && input.capabilities.structuredOutput === false) {
    return false;
  }
  if (input.capabilities?.structuredOutput === true) return true;
  return input.model?.supportsStructuredOutput === true;
}

export function structuredOutputModeForProvider(providerType: string): StructuredOutputMode {
  return Object.hasOwn(STRUCTURED_OUTPUT_MODE_BY_PROVIDER, providerType)
    ? (STRUCTURED_OUTPUT_MODE_BY_PROVIDER[providerType] as StructuredOutputMode)
    : 'prompt';
}

/** Selects native schema, tool or prompt structured mode; unsupported providers route elsewhere. */
export function selectStructuredOutputMode(
  input: StructuredOutputSelectionInput,
): StructuredOutputSelection {
  if (input.schema !== undefined) {
    const validation = validateResponseSchema(input.schema, input.schemaLimits);
    if (!validation.ok) {
      return { supported: false, reason: 'invalid_schema', error: validation.error };
    }
  }
  if (!supportsStructuredOutput(input)) {
    return { supported: false, reason: 'provider_unsupported' };
  }
  return { supported: true, mode: structuredOutputModeForProvider(input.providerType) };
}

export class StructuredOutputSession {
  private readonly options: StructuredOutputSessionOptions;
  private readonly validator: StructuredOutputValidator;
  private readonly maxRepairAttempts: number;
  private readonly maxRepairPromptChars: number;
  private readonly clock: () => number;

  constructor(options: StructuredOutputSessionOptions) {
    const maxRepairAttempts =
      options.maxRepairAttempts ?? DEFAULT_STRUCTURED_OUTPUT_REPAIR_ATTEMPTS;
    if (
      !Number.isInteger(maxRepairAttempts) ||
      maxRepairAttempts < 0 ||
      maxRepairAttempts > STRUCTURED_OUTPUT_MAX_REPAIR_ATTEMPTS
    ) {
      throw new RangeError(
        `Structured output maxRepairAttempts must be an integer in [0, ${STRUCTURED_OUTPUT_MAX_REPAIR_ATTEMPTS}]`,
      );
    }
    const maxRepairPromptChars =
      options.maxRepairPromptChars ?? STRUCTURED_OUTPUT_MAX_REPAIR_PROMPT_CHARS;
    if (
      !Number.isInteger(maxRepairPromptChars) ||
      maxRepairPromptChars < 32 ||
      maxRepairPromptChars > 65_536
    ) {
      throw new RangeError('Structured output maxRepairPromptChars is out of bounds');
    }
    this.options = options;
    this.maxRepairAttempts = maxRepairAttempts;
    this.maxRepairPromptChars = maxRepairPromptChars;
    this.clock = options.clock ?? Date.now;
    this.validator = new StructuredOutputValidator({ limits: options.limits });
  }

  async produce(
    initial: string | JsonValue,
    generate: StructuredRepairGenerator,
  ): Promise<StructuredOutputRepairResult> {
    const compiledResult = this.validator.compile(this.options.schema);
    if (!compiledResult.ok) {
      return {
        ok: false,
        error: compiledResult.error,
        errors: [compiledResult.error.message],
        repairsUsed: 0,
      };
    }
    const compiled = compiledResult.schema;
    let lastOutput = initial;
    let validation = this.validateCandidate(compiled, lastOutput);
    if (validation.ok) return { ok: true, value: validation.value, repairsUsed: 0 };
    let errors = validation.errors;
    let lastText = typeof lastOutput === 'string' ? lastOutput : JSON.stringify(lastOutput);

    for (let attempt = 1; attempt <= this.maxRepairAttempts; attempt += 1) {
      const limitError = this.repairLimitError(attempt - 1);
      if (limitError) {
        return { ok: false, error: limitError, errors, repairsUsed: attempt - 1 };
      }
      const prompt = buildRepairPrompt({
        errors,
        previousOutput: lastText,
        maxChars: this.maxRepairPromptChars,
      });
      lastOutput = await generate({
        attempt,
        errors: [...errors],
        previousOutput: lastText,
        prompt,
      });
      validation = this.validateCandidate(compiled, lastOutput);
      if (validation.ok) {
        return { ok: true, value: validation.value, repairsUsed: attempt };
      }
      errors = validation.errors;
      lastText = typeof lastOutput === 'string' ? lastOutput : JSON.stringify(lastOutput);
    }

    return {
      ok: false,
      error: invalidOutputError('repairs_exhausted', this.maxRepairAttempts),
      errors,
      repairsUsed: this.maxRepairAttempts,
    };
  }

  private validateCandidate(
    compiled: CompiledStructuredSchema,
    candidate: string | JsonValue,
  ): StructuredValidationResult {
    if (typeof candidate === 'string') return compiled.validateText(candidate);
    return compiled.validateValue(candidate);
  }

  private repairLimitError(repairsUsed: number): LlmErrorEnvelope | null {
    if (this.options.budget?.checkDeadline()) {
      return invalidOutputError('deadline_exceeded', repairsUsed);
    }
    if (this.options.deadlineMs !== undefined && this.clock() >= this.options.deadlineMs) {
      return invalidOutputError('deadline_exceeded', repairsUsed);
    }
    const repairBudgetError = this.options.repairBudgetError?.();
    if (repairBudgetError) return repairBudgetError;
    if (this.options.canRepair && !this.options.canRepair()) {
      return invalidOutputError('budget_exhausted', repairsUsed);
    }
    return null;
  }
}
