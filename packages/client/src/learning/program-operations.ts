// Shared program operations for clients and the local CLI. Validation, diff and export are pure
// helpers over @ophinion/program; host-backed methods read the graph snapshot directly and submit
// program applies through the typed learning client.

import type {
  BuildProgramOptions,
  ProgramDiagnostic,
  ProgramDiff,
  ProgramDiffSummary,
  ProgramDocument,
} from '@ophinion/program';
import {
  buildProgramDocument,
  diffProgramAgainstGraph,
  parseProgramDocument,
  validateProgramDocument,
} from '@ophinion/program';
import type { LearningConceptView } from '@ophinion/protocol/learning/descriptor';
import { learningGraph } from '@ophinion/protocol/learning/descriptor';
import { LearningGraphSyncResponseSchema } from '@ophinion/protocol/learning/schemas';
import type { SyncHost, SyncTransactionResult } from '../sync/index.js';
import { SyncRpcError } from '../sync/index.js';
import type { LearningClient } from './index.js';

export type ProgramCheckOutcome =
  | {
      readonly ok: true;
      readonly document: ProgramDocument;
      readonly diff: ProgramDiff;
    }
  | {
      readonly ok: false;
      readonly diagnostics: ProgramDiagnostic[];
    };

export type ProgramApplyOutcome =
  | {
      readonly ok: false;
      readonly diagnostics: ProgramDiagnostic[];
    }
  | {
      readonly ok: true;
      readonly document: ProgramDocument;
      readonly diff: ProgramDiff;
      readonly summary: ProgramDiffSummary;
      readonly transaction: SyncTransactionResult;
    };

export interface ProgramOperationsOptions {
  readonly host: SyncHost;
  readonly learning: LearningClient;
}

/**
 * Validate a program document (raw JSON text/bytes or an unknown parsed value) and diff it against
 * the supplied graph views. Pure: neither the input nor the graph is mutated.
 */
export function checkProgramDocument(
  input: unknown,
  graph: readonly LearningConceptView[],
): ProgramCheckOutcome {
  const validation =
    typeof input === 'string' || input instanceof Uint8Array
      ? parseProgramDocument(input)
      : validateProgramDocument(input);
  if (!validation.ok) return { ok: false, diagnostics: validation.errors };
  return {
    ok: true,
    document: validation.document,
    diff: diffProgramAgainstGraph(validation.document, graph),
  };
}

/** Build a deterministic program document from graph views, omitting all learning evidence. */
export function exportGraphProgram(
  graph: readonly LearningConceptView[],
  options: BuildProgramOptions = {},
): ProgramDocument {
  return buildProgramDocument({ concepts: graph }, options);
}

/** Reads the learning graph snapshot through the existing sync request frame. */
export async function readGraphSnapshot(host: SyncHost): Promise<LearningConceptView[]> {
  const payload = await host.request(
    { type: learningGraph.requestType, args: {} },
    learningGraph.responseType,
  );
  const parsed = LearningGraphSyncResponseSchema.parse({
    type: learningGraph.responseType,
    payload,
  });
  if (parsed.payload.error !== null) throw new SyncRpcError(parsed.payload.error);
  const snapshot = parsed.payload.snapshot;
  if (snapshot === undefined) {
    throw new Error('Graph snapshot response did not include a snapshot');
  }
  return snapshot.items.map((item) => item.value);
}

/** Host-backed check, apply and export operations over one runtime connection. */
export class ProgramOperations {
  private readonly host: SyncHost;
  private readonly learning: LearningClient;

  constructor(options: ProgramOperationsOptions) {
    this.host = options.host;
    this.learning = options.learning;
  }

  readGraph(): Promise<LearningConceptView[]> {
    return readGraphSnapshot(this.host);
  }

  async check(input: unknown): Promise<ProgramCheckOutcome> {
    const graph = await this.readGraph();
    return checkProgramDocument(input, graph);
  }

  async apply(input: unknown): Promise<ProgramApplyOutcome> {
    const graph = await this.readGraph();
    const checked = checkProgramDocument(input, graph);
    if (!checked.ok) return { ok: false, diagnostics: checked.diagnostics };
    const transaction = await this.learning.applyProgram(checked.document);
    return {
      ok: true,
      document: checked.document,
      diff: checked.diff,
      summary: checked.diff.summary,
      transaction,
    };
  }

  async exportGraph(options: BuildProgramOptions = {}): Promise<ProgramDocument> {
    return exportGraphProgram(await this.readGraph(), options);
  }
}

export function createProgramOperations(options: ProgramOperationsOptions): ProgramOperations {
  return new ProgramOperations(options);
}
