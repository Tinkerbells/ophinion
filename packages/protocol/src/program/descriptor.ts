// Program generation wire contract shared by the daemon settings channel and local clients.
// Pure types and constants; Zod schemas live in schemas.ts.

import type { ProgramDiagnostic, ProgramDiff, ProgramDocument } from '@ophinion/program';
import type { TaskBudget, TaskRoute } from '../llm/descriptor.js';

export const PROGRAM_GENERATION_STATUSES = [
  'queued',
  'running',
  'ready',
  'failed',
  'cancelled',
  'applied',
  'rejected',
] as const;
export type ProgramGenerationStatus = (typeof PROGRAM_GENERATION_STATUSES)[number];

export const PROGRAM_GENERATION_GOAL_MAX_LENGTH = 8000;
export const PROGRAM_GENERATION_MATERIAL_MAX_LENGTH = 24_000;
export const PROGRAM_GENERATION_TITLE_MAX_LENGTH = 256;
export const PROGRAM_GENERATION_INSTRUCTION_MAX_LENGTH = 4000;
export const PROGRAM_GENERATION_ID_MAX_LENGTH = 128;
export const PROGRAM_GENERATION_LIST_DEFAULT_LIMIT = 20;
export const PROGRAM_GENERATION_LIST_MAX_LIMIT = 50;
export const PROGRAM_GENERATION_MAX_ATTEMPTS = 2;

export const PROGRAM_GENERATION_ERROR_CODE_MAX_LENGTH = 128;
export const PROGRAM_GENERATION_ERROR_MESSAGE_MAX_LENGTH = 1024;
export const PROGRAM_GENERATION_DIAGNOSTIC_PATH_MAX_LENGTH = 512;
export const PROGRAM_GENERATION_DIAGNOSTICS_MAX_COUNT = 2048;

export type ProgramGenerationSource =
  | { kind: 'goal'; text: string }
  | { kind: 'material'; title?: string; text: string }
  | { kind: 'chat'; sessionId: string };

export type ProgramGenerationSourceSummary = {
  kind: 'goal' | 'material' | 'chat';
  chatSessionId?: string;
  title?: string;
};

export interface ProgramGenerationRequest {
  source: ProgramGenerationSource;
  instruction?: string;
  route?: TaskRoute;
  idempotencyKey: string;
  budget?: TaskBudget;
  deadlineAt?: string;
}

export interface ProgramGenerationError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ProgramGenerationRecord {
  id: string;
  source: ProgramGenerationSourceSummary;
  instruction?: string;
  status: ProgramGenerationStatus;
  attempts: number;
  maxAttempts: number;
  document?: ProgramDocument;
  digest?: string;
  diff?: ProgramDiff;
  diagnostics?: ProgramDiagnostic[];
  error?: ProgramGenerationError;
  taskId?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string | null;
  appliedAt?: string | null;
  rejectedAt?: string | null;
  appliedSyncId?: number | null;
}

export interface ProgramGenerationListResult {
  generations: ProgramGenerationRecord[];
}
