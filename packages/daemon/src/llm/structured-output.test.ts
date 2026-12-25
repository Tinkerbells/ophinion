import { describe, expect, test } from 'vitest';
import type { JsonSchema } from '@ophinion/protocol/llm/descriptor';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  DEFAULT_STRUCTURED_OUTPUT_REPAIR_ATTEMPTS,
  StructuredOutputSession,
  StructuredOutputValidator,
  buildRepairPrompt,
  parseStructuredJson,
  selectStructuredOutputMode,
  structuredOutputModeForProvider,
  supportsStructuredOutput,
  validateResponseSchema,
  type StructuredRepairGenerateInput,
} from './structured-output.js';

const ANSWER_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    answer: { type: 'string' },
    score: { type: 'number', minimum: 0, maximum: 1 },
  },
  required: ['answer'],
  additionalProperties: false,
};

function nestedSchema(depth: number): JsonSchema {
  let schema: JsonSchema = { type: 'string' };
  for (let index = 0; index < depth; index += 1) {
    schema = { type: 'object', properties: { next: schema } };
  }
  return schema;
}

describe('schema and output validation', () => {
  test('validates valid structured output and reports bounded schema errors', () => {
    const validator = new StructuredOutputValidator();
    const validValue = validator.validate(ANSWER_SCHEMA, { answer: 'yes', score: 0.5 });
    expect(validValue).toEqual({
      ok: true,
      value: { answer: 'yes', score: 0.5 },
    });
    const validText = validator.validateText(ANSWER_SCHEMA, '{"answer":"yes"}');
    expect(validText.ok).toBe(true);
    const fenced = validator.validateText(ANSWER_SCHEMA, '```json\n{"answer":"fenced"}\n```');
    expect(fenced.ok).toBe(true);
    if (fenced.ok) expect(fenced.value).toEqual({ answer: 'fenced' });

    const missing = validator.validate(ANSWER_SCHEMA, { score: 0.5 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('llm_invalid_output');
      expect(missing.errors.length).toBeGreaterThan(0);
      expect(missing.errors.every((line) => line.length <= 256)).toBe(true);
    }
    const invalidJson = validator.validateText(ANSWER_SCHEMA, 'not json');
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) expect(invalidJson.error.code).toBe('llm_invalid_output');
    const wrongType = validator.validate(ANSWER_SCHEMA, { answer: 42, extra: true });
    expect(wrongType.ok).toBe(false);
    if (!wrongType.ok) expect(wrongType.errors.length).toBeGreaterThan(1);
    expect(parseStructuredJson('  [1,2] ')).toEqual({ ok: true, value: [1, 2] });
    expect(parseStructuredJson('').ok).toBe(false);
  });

  test('rejects oversized, too deep, too many nodes or unsupported schema shapes', () => {
    expect(validateResponseSchema(ANSWER_SCHEMA)).toEqual({ ok: true });
    const oversized = validateResponseSchema(
      { type: 'string', description: 'x'.repeat(200) },
      { maxBytes: 100 },
    );
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error.code).toBe('invalid_request');

    const deep = validateResponseSchema(nestedSchema(20));
    expect(deep.ok).toBe(false);
    if (!deep.ok) expect(deep.error.message).toContain('depth');

    const manyNodes = validateResponseSchema(
      {
        type: 'object',
        properties: {
          a: { type: 'string' },
          b: { type: 'string' },
          c: { type: 'string' },
        },
      },
      { maxNodes: 5 },
    );
    expect(manyNodes.ok).toBe(false);
    if (!manyNodes.ok) expect(manyNodes.error.message).toContain('node');

    const unsupported = validateResponseSchema({
      type: 'object',
      anyOf: [{ type: 'string' }, { type: 'number' }],
    } as unknown as JsonSchema);
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.error.message).toContain('Unsupported');

    const badPattern = validateResponseSchema({
      type: 'string',
      pattern: '[',
    });
    expect(badPattern.ok).toBe(false);
    const invalidType = validateResponseSchema({
      type: 'object',
    });
    expect(invalidType.ok).toBe(true);
    const badType = validateResponseSchema({ type: 'date' } as unknown as JsonSchema);
    expect(badType.ok).toBe(false);
    expect(validateResponseSchema('string').ok).toBe(false);
    expect(validateResponseSchema(null).ok).toBe(false);
  });
});

describe('structured output repair', () => {
  test('returns a valid initial output without invoking repair', async () => {
    const session = new StructuredOutputSession({ schema: ANSWER_SCHEMA });
    let calls = 0;
    const result = await session.produce('{"answer":"ok"}', async () => {
      calls += 1;
      return '{"answer":"never"}';
    });
    expect(result).toEqual({ ok: true, value: { answer: 'ok' }, repairsUsed: 0 });
    expect(calls).toBe(0);
  });

  test('repairs invalid output once and bounds the repair prompt', async () => {
    const session = new StructuredOutputSession({
      schema: ANSWER_SCHEMA,
      maxRepairPromptChars: 256,
    });
    const seen: StructuredRepairGenerateInput[] = [];
    const result = await session.produce('{"score":0.5}', async (input) => {
      seen.push(input);
      return '{"answer":"fixed","score":0.5}';
    });
    expect(result).toEqual({
      ok: true,
      value: { answer: 'fixed', score: 0.5 },
      repairsUsed: 1,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.attempt).toBe(1);
    expect(seen[0]?.errors.length).toBeGreaterThan(0);
    expect(seen[0]?.prompt.length).toBeLessThanOrEqual(256);
    expect(seen[0]?.prompt).toContain('Previous output');
  });

  test('fails with llm_invalid_output when repair attempts are exhausted', async () => {
    const session = new StructuredOutputSession({
      schema: ANSWER_SCHEMA,
      maxRepairAttempts: DEFAULT_STRUCTURED_OUTPUT_REPAIR_ATTEMPTS,
    });
    let calls = 0;
    const result = await session.produce('{"answer":1}', async () => {
      calls += 1;
      return '{"answer":false}';
    });
    expect(calls).toBe(DEFAULT_STRUCTURED_OUTPUT_REPAIR_ATTEMPTS);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('llm_invalid_output');
      expect(result.error.details).toMatchObject({ reason: 'repairs_exhausted' });
      expect(result.repairsUsed).toBe(DEFAULT_STRUCTURED_OUTPUT_REPAIR_ATTEMPTS);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  test('stops repair on deadline or budget exhaustion with llm_invalid_output', async () => {
    let now = 1000;
    const deadlineSession = new StructuredOutputSession({
      schema: ANSWER_SCHEMA,
      clock: () => now,
      deadlineMs: 2000,
      maxRepairAttempts: 3,
    });
    let calls = 0;
    const deadlineResult = await deadlineSession.produce('{"answer":1}', async (input) => {
      calls += 1;
      if (input.attempt === 1) now = 3000;
      return '{"answer":2}';
    });
    expect(calls).toBe(1);
    expect(deadlineResult.ok).toBe(false);
    if (!deadlineResult.ok) {
      expect(deadlineResult.error.code).toBe('llm_invalid_output');
      expect(deadlineResult.error.details).toMatchObject({ reason: 'deadline_exceeded' });
      expect(deadlineResult.repairsUsed).toBe(1);
    }

    const budgetSession = new StructuredOutputSession({
      schema: ANSWER_SCHEMA,
      maxRepairAttempts: 3,
      budget: {
        checkDeadline: () =>
          createLlmErrorEnvelope({
            code: 'llm_timeout',
            message: 'expired',
            retryable: false,
          }),
      },
    });
    const budgetResult = await budgetSession.produce('{"answer":1}', async () => {
      throw new Error('repair should not be called');
    });
    expect(budgetResult.ok).toBe(false);
    if (!budgetResult.ok) {
      expect(budgetResult.error.code).toBe('llm_invalid_output');
      expect(budgetResult.error.details).toMatchObject({ reason: 'deadline_exceeded' });
      expect(budgetResult.repairsUsed).toBe(0);
    }

    const canRepairSession = new StructuredOutputSession({
      schema: ANSWER_SCHEMA,
      canRepair: () => false,
    });
    const canRepairResult = await canRepairSession.produce('{"answer":1}', async () => {
      throw new Error('repair should not be called');
    });
    expect(canRepairResult.ok).toBe(false);
    if (!canRepairResult.ok) {
      expect(canRepairResult.error.details).toMatchObject({ reason: 'budget_exhausted' });
    }

    const invalidSchemaSession = new StructuredOutputSession({
      schema: { type: 'string', anyOf: [] } as unknown as JsonSchema,
    });
    const invalidSchemaResult = await invalidSchemaSession.produce('"x"', async () => '"y"');
    expect(invalidSchemaResult.ok).toBe(false);
    if (!invalidSchemaResult.ok) expect(invalidSchemaResult.error.code).toBe('invalid_request');
  });

  test('preserves a concrete repair budget error without invoking generation', async () => {
    const session = new StructuredOutputSession({
      schema: ANSWER_SCHEMA,
      repairBudgetError: () =>
        createLlmErrorEnvelope({
          code: 'llm_budget_exhausted',
          message: 'Output token budget exhausted',
          retryable: false,
        }),
    });
    let calls = 0;
    const result = await session.produce('{"answer":1}', async () => {
      calls += 1;
      return '{"answer":"never"}';
    });
    expect(calls).toBe(0);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('llm_budget_exhausted');
      expect(result.repairsUsed).toBe(0);
    }
  });

  test('truncates long repair prompts deterministically and validates bounds', () => {
    const prompt = buildRepairPrompt({
      errors: ['/answer must be string', 'x'.repeat(100)],
      previousOutput: 'y'.repeat(1000),
      maxChars: 400,
    });
    expect(prompt.length).toBeLessThanOrEqual(400);
    expect(prompt).toContain('...[truncated]');
    expect(prompt).toContain('/answer');
    expect(() => buildRepairPrompt({ errors: [], previousOutput: '', maxChars: 10 })).toThrow(
      RangeError,
    );
    expect(
      () =>
        new StructuredOutputSession({
          schema: ANSWER_SCHEMA,
          maxRepairAttempts: 99,
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new StructuredOutputSession({
          schema: ANSWER_SCHEMA,
          maxRepairPromptChars: 4,
        }),
    ).toThrow(RangeError);
  });
});

describe('provider structured mode selection', () => {
  test('selects native schema, tool or prompt modes from provider capabilities', () => {
    expect(structuredOutputModeForProvider('openai-compatible')).toBe('json-schema');
    expect(structuredOutputModeForProvider('anthropic')).toBe('tool');
    expect(structuredOutputModeForProvider('ollama')).toBe('json-schema');
    expect(structuredOutputModeForProvider('claude-code')).toBe('prompt');
    expect(structuredOutputModeForProvider('unknown-provider')).toBe('prompt');

    expect(
      selectStructuredOutputMode({
        providerType: 'openai-compatible',
        capabilities: { structuredOutput: true },
        schema: ANSWER_SCHEMA,
      }),
    ).toEqual({ supported: true, mode: 'json-schema' });
    expect(
      selectStructuredOutputMode({
        providerType: 'anthropic',
        model: { supportsStructuredOutput: true },
        schema: ANSWER_SCHEMA,
      }),
    ).toEqual({ supported: true, mode: 'tool' });
    expect(
      selectStructuredOutputMode({
        providerType: 'openai-compatible',
        capabilities: { structuredOutput: false },
        schema: ANSWER_SCHEMA,
      }),
    ).toEqual({ supported: false, reason: 'provider_unsupported' });
    expect(
      selectStructuredOutputMode({
        providerType: 'openai-compatible',
        capabilities: { structuredOutput: true },
        model: { supportsStructuredOutput: false },
        schema: ANSWER_SCHEMA,
      }),
    ).toEqual({ supported: false, reason: 'provider_unsupported' });
    expect(supportsStructuredOutput({})).toBe(false);
    expect(supportsStructuredOutput({ model: { supportsStructuredOutput: true } })).toBe(true);
    expect(
      supportsStructuredOutput({
        capabilities: { structuredOutput: true },
        model: { supportsStructuredOutput: false },
      }),
    ).toBe(false);
  });

  test('rejects an invalid schema during provider routing selection', () => {
    const selection = selectStructuredOutputMode({
      providerType: 'openai-compatible',
      capabilities: { structuredOutput: true },
      schema: { type: 'string', anyOf: [] } as unknown as JsonSchema,
    });
    expect(selection.supported).toBe(false);
    if (!selection.supported) {
      expect(selection.reason).toBe('invalid_schema');
      expect(selection.error?.code).toBe('invalid_request');
    }
  });
});
