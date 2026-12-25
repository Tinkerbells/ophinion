// Structured error shared by LLM settings commands and terminal task records.

import type { LlmErrorEnvelope } from '@ophinion/protocol/llm';

/** Structured gateway error returned by `llm.settings.response`; transport failures stay SyncRpcError. */
export class LlmSettingsError extends Error {
  readonly envelope: LlmErrorEnvelope;

  constructor(envelope: LlmErrorEnvelope) {
    super(envelope.message);
    this.name = 'LlmSettingsError';
    this.envelope = envelope;
  }
}
