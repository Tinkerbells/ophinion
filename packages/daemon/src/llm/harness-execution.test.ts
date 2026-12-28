import { describe, expect, test } from 'vitest';
import type { ProviderCapabilities, TaskRecord } from '@ophinion/protocol/llm';
import { isTutorTask, supportsIsolatedTutorMcp } from './harness-execution.js';

const isolatedCapabilities: ProviderCapabilities = {
  structuredOutput: false,
  streaming: true,
  reasoningStream: true,
  vision: false,
  toolCalling: false,
  harnessTools: true,
  coreMcpTools: true,
  isolatedMcpTools: true,
  webTools: false,
  toolCategories: ['web', 'shell', 'files', 'mcp', 'other'],
  permissionTiers: ['no_tools', 'workspace'],
  usageReporting: true,
  costReporting: true,
  modelDiscovery: true,
};

describe('tutor harness capability gate', () => {
  test('allows only OMP with the explicit probed isolation marker and no-tools tier', () => {
    expect(supportsIsolatedTutorMcp('omp', isolatedCapabilities)).toBe(true);
    expect(supportsIsolatedTutorMcp('codex', isolatedCapabilities)).toBe(false);
    expect(supportsIsolatedTutorMcp('claude-code', isolatedCapabilities)).toBe(false);
    expect(
      supportsIsolatedTutorMcp('omp', {
        ...isolatedCapabilities,
        isolatedMcpTools: undefined,
      }),
    ).toBe(false);
    expect(
      supportsIsolatedTutorMcp('omp', {
        ...isolatedCapabilities,
        isolatedMcpTools: false,
      }),
    ).toBe(false);
    expect(
      supportsIsolatedTutorMcp('omp', {
        ...isolatedCapabilities,
        coreMcpTools: false,
      }),
    ).toBe(false);
    expect(
      supportsIsolatedTutorMcp('omp', {
        ...isolatedCapabilities,
        permissionTiers: ['workspace'],
      }),
    ).toBe(false);
    expect(
      supportsIsolatedTutorMcp('omp', {
        ...isolatedCapabilities,
        toolCategories: ['web', 'shell'],
      }),
    ).toBe(false);
  });

  test('recognizes a tutor marker only when the chat turn carries it', () => {
    const recordWith = (chat: unknown): Pick<TaskRecord, 'request'> =>
      ({ request: { chat } }) as unknown as Pick<TaskRecord, 'request'>;
    expect(isTutorTask(recordWith({ tutor: { intent: 'conversation' } }))).toBe(true);
    expect(isTutorTask(recordWith({}))).toBe(false);
    expect(isTutorTask(recordWith(undefined))).toBe(false);
  });
});
