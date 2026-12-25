import { describe, expect, test } from 'vitest';
import {
  GatewayError,
  createRedactor,
  createSafeLogger,
  redactSecrets,
  redactSecretsWithMarker,
  toGatewayErrorEnvelope,
} from './errors.js';
import { TaskEventBuffer } from './events.js';

describe('gateway error helpers', () => {
  test('maps gateway and unknown errors to safe envelopes and redacts secrets', () => {
    const secret = 'sk-live-secret';
    const envelope = toGatewayErrorEnvelope(
      new GatewayError({
        code: 'llm_auth_failed',
        message: `Authorization failed with ${secret} /home/private`,
        retryable: false,
      }),
      [secret],
    );
    expect(envelope).toMatchObject({ code: 'llm_auth_failed', retryable: false });
    expect(envelope.message).not.toContain(secret);
    expect(envelope.message).toContain('[redacted]');
    expect(toGatewayErrorEnvelope(new Error('TypeError: bug at /home/private'))).toEqual({
      code: 'internal',
      message: 'The gateway could not complete the task.',
      retryable: false,
    });
    expect(redactSecrets(`a${secret}b`, [secret])).toBe('a[redacted]b');
    expect(createRedactor([secret]).value({ nested: [secret] })).toEqual({
      nested: ['[redacted]'],
    });
  });

  test('redaction preserves replacement markers across repeated passes', () => {
    expect(redactSecrets(`a${'secret'}b`, ['secret'])).toBe('a[redacted]b');
    const once = redactSecrets('redact', ['redact']);
    expect(once).toBe('[redacted]');
    expect(redactSecrets(once, ['redact'])).toBe('[redacted]');
    expect(redactSecrets('keep [redacted] and [REDACTED] ok', ['secret'])).toBe(
      'keep [redacted] and [REDACTED] ok',
    );
    expect(redactSecrets('literal [redacted] token', ['token'])).toBe(
      'literal [redacted] [redacted]',
    );
  });

  test('redaction preserves markers whose text overlaps a secret across repeated passes', () => {
    expect(redactSecrets('keep [redacted] and [REDACTED]', ['redacted', 'REDACTED'])).toBe(
      'keep [redacted] and [REDACTED]',
    );
    const once = redactSecretsWithMarker(
      'REDACTED and redacted',
      ['REDACTED', 'redacted'],
      '[REDACTED]',
    );
    expect(once).toBe('[REDACTED] and [REDACTED]');
    expect(redactSecretsWithMarker(once, ['REDACTED', 'redacted'], '[REDACTED]')).toBe(once);
  });

  test('structured logger reports sink failures instead of swallowing', () => {
    const failures: unknown[] = [];
    const logger = createSafeLogger({
      sink: {
        write() {
          throw new Error('disk full');
        },
      },
      secrets: ['top-secret'],
      onError: (error) => failures.push(error),
    });
    logger.info('task.started', { token: 'top-secret' });
    expect(failures).toHaveLength(1);
  });
});

describe('task event buffer', () => {
  test('bounds count, isolates listener failures and drops oldest metadata', () => {
    const errors: unknown[] = [];
    const buffer = new TaskEventBuffer({
      maxEvents: 2,
      maxBytes: 256,
      onError: (e) => errors.push(e),
    });
    const seen: string[] = [];
    buffer.subscribe((event) => seen.push(event.kind));
    buffer.subscribe(() => {
      throw new Error('listener failed');
    });
    buffer.push({ kind: 'status', taskId: 't1', status: 'queued', at: 'now' });
    buffer.push({ kind: 'status', taskId: 't1', status: 'running', at: 'now' });
    buffer.push({ kind: 'status', taskId: 't1', status: 'succeeded', at: 'now' });
    expect(seen).toEqual(['status', 'status', 'status']);
    expect(errors).toHaveLength(3);
    expect(buffer.size).toBe(2);
    expect(buffer.droppedCount).toBe(1);
    expect(buffer.snapshot().events.map((event) => event.kind)).toEqual(['status', 'status']);
    buffer.close();
    buffer.push({ kind: 'status', taskId: 't1', status: 'cancelled', at: 'now' });
    expect(buffer.size).toBe(2);
  });
});
