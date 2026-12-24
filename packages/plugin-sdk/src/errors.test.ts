import { describe, expect, test } from 'vitest';
import {
  PLUGIN_ERROR_CODES,
  PLUGIN_ERROR_MESSAGE_MAX_LENGTH,
  PluginError,
  PluginErrorInfoSchema,
  isRetryablePluginErrorCode,
  toPluginErrorInfo,
  type PluginErrorCode,
} from './errors.js';

const RETRYABLE_CODES: Partial<Record<PluginErrorCode, true>> = {
  activation_timeout: true,
  cleanup_timeout: true,
  service_unavailable: true,
};

describe('PluginError', () => {
  test('carries stable code, message, retryable default and optional cause', () => {
    const cause = new Error('socket closed');
    const error = new PluginError('service_unavailable', 'LLM gateway unavailable', { cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PluginError);
    expect(error.name).toBe('PluginError');
    expect(error.code).toBe('service_unavailable');
    expect(error.message).toBe('LLM gateway unavailable');
    expect(error.retryable).toBe(true);
    expect(error.cause).toBe(cause);
  });

  test('allows overriding retryability per occurrence', () => {
    const error = new PluginError('activation_timeout', 'Timed out', { retryable: false });
    expect(error.retryable).toBe(false);
    const withoutCause = new PluginError('invalid_manifest', 'Bad manifest');
    expect(withoutCause.retryable).toBe(false);
    expect(withoutCause.cause).toBeUndefined();
  });

  test('classifies transient codes as retryable', () => {
    for (const code of PLUGIN_ERROR_CODES) {
      expect(isRetryablePluginErrorCode(code), code).toBe(RETRYABLE_CODES[code] === true);
    }
  });
});

describe('toPluginErrorInfo', () => {
  test('maps PluginError to a bounded status-safe shape without stack', () => {
    const info = toPluginErrorInfo(new PluginError('duplicate_contribution', 'Duplicate id'));
    expect(info).toEqual({
      code: 'duplicate_contribution',
      message: 'Duplicate id',
      retryable: false,
    });
    expect(Object.keys(info).sort()).toEqual(['code', 'message', 'retryable']);
    expect(PluginErrorInfoSchema.safeParse(info).success).toBe(true);
    expect('stack' in info).toBe(false);
  });

  test('maps arbitrary errors and thrown values to the fallback code', () => {
    const error = new Error('boom');
    error.stack = 'sensitive stack frame';
    const mapped = toPluginErrorInfo(error);
    expect(mapped).toEqual({
      code: 'activation_failed',
      message: 'Plugin operation failed',
      retryable: false,
    });
    expect(JSON.stringify(mapped)).not.toContain('sensitive stack frame');
    expect(Object.keys(mapped).sort()).toEqual(['code', 'message', 'retryable']);

    expect(toPluginErrorInfo('plain failure')).toEqual({
      code: 'activation_failed',
      message: 'Plugin operation failed',
      retryable: false,
    });
    expect(toPluginErrorInfo({ reason: 'unknown' })).toEqual({
      code: 'activation_failed',
      message: 'Plugin operation failed',
      retryable: false,
    });
    expect(toPluginErrorInfo(null, 'host_closed')).toEqual({
      code: 'host_closed',
      message: 'Plugin operation failed',
      retryable: false,
    });
    expect(toPluginErrorInfo(new Error('later'), 'activation_timeout')).toEqual({
      code: 'activation_timeout',
      message: 'Plugin operation failed',
      retryable: true,
    });
  });

  test('bounds and normalizes messages so status info always passes the schema', () => {
    const long = new PluginError('invalid_manifest', `  ${'x'.repeat(2000)}  `);
    const mapped = toPluginErrorInfo(long);
    expect(mapped.message).toHaveLength(PLUGIN_ERROR_MESSAGE_MAX_LENGTH);
    expect(PluginErrorInfoSchema.safeParse(mapped).success).toBe(true);

    const blank = toPluginErrorInfo(new PluginError('activation_failed', '   '));
    expect(blank.message).toBe('Plugin operation failed');
    expect(PluginErrorInfoSchema.safeParse(blank).success).toBe(true);
  });
});
