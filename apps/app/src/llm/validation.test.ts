// New file (not derived from Paseo): tests for app-local LLM connection validation and redaction.

import { describe, expect, test } from 'vitest';
import { providerConfigFromSnapshot, sanitizeLlmDiagnostic } from './validation';
import type { ProviderConfigSnapshot } from '@ophinion/protocol/llm';

describe('sanitizeLlmDiagnostic', () => {
  test('redacts authorization headers without leaking the bearer credential', () => {
    const sanitized = sanitizeLlmDiagnostic(
      'Authorization: Bearer top-secret-credential failed at /home/user/secret token=abc',
    );
    expect(sanitized).not.toBeNull();
    expect(sanitized).not.toContain('top-secret-credential');
    expect(sanitized).not.toContain('/home/user/secret');
    expect(sanitized).not.toContain('token=abc');
  });

  test('redacts the active session token and bounds the result', () => {
    const sanitized = sanitizeLlmDiagnostic(
      `session rejected runtime-secret-token ${'x'.repeat(400)}`,
      'runtime-secret-token',
    );
    expect(sanitized).not.toBeNull();
    expect(sanitized).not.toContain('runtime-secret-token');
    expect(sanitized?.length).toBeLessThanOrEqual(240);
  });
});

describe('providerConfigFromSnapshot', () => {
  test('keeps non-secret settings while excluding secret values', () => {
    const snapshot: ProviderConfigSnapshot = {
      id: 'omp-1',
      type: 'omp',
      label: 'OMP',
      enabled: true,
      settings: { command: 'omp', model: 'model-a', maxTokens: 4096, apiKey: 'leaked-secret' },
      secretPresence: { apiKey: true },
      tools: { enabled: false, disabledTools: [] },
      status: { state: 'ready' },
      capabilities: {
        structuredOutput: false,
        streaming: false,
        vision: false,
        toolCalling: false,
        harnessTools: false,
        coreMcpTools: false,
        toolCategories: [],
        permissionTiers: [],
        usageReporting: false,
        costReporting: false,
        modelDiscovery: false,
      },
      catalog: { models: [] },
      consents: { hostTools: false, network: false },
    };
    const config = providerConfigFromSnapshot(snapshot);
    expect(config.settings).toEqual({ command: 'omp', model: 'model-a', maxTokens: 4096 });
    expect(JSON.stringify(config)).not.toContain('leaked-secret');
  });
});
