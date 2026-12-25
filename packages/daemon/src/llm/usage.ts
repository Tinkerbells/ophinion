import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  LLM_TASK_MAX_COST_USD,
  LLM_TASK_MAX_TOKENS,
  LLM_TASK_MAX_WALL_MS,
  type CatalogModel,
  type LlmErrorEnvelope,
  type ModelPricing,
  type SpendingCapConfig,
  type TaskBudget,
  type TaskMessage,
  type TaskRecord,
  type TaskUsage,
} from '@ophinion/protocol/llm/descriptor';

export const CHARS_PER_TOKEN_ESTIMATE = 4;
export const MESSAGE_OVERHEAD_TOKENS = 4;
export const IMAGE_TOKEN_ESTIMATE = 1000;
export const DEFAULT_MAX_RESERVATIONS = 1024;

export interface ProviderUsageReport {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  reportedCostUsd?: number | null;
}

export interface CostComputation {
  costUsd: number | null;
  costKnown: boolean;
}

export interface DeadlineInput {
  deadlineAt: string;
  maxWallMs: number;
  acceptedAtMs: number;
}

export interface TaskBudgetTrackerOptions {
  budget: TaskBudget;
  deadlineAt: string;
  acceptedAtMs?: number;
  clock?: () => number;
  pricing?: ModelPricing | null;
  /** Usage already consumed by earlier attempts of the same task (retries/fallbacks). */
  initialUsage?: TaskUsage;
}

export interface RecordUsageOptions {
  inputEstimateTokens?: number;
  outputEstimateTokens?: number;
  pricing?: ModelPricing | null;
}

export interface UsageBudgetUpdate {
  attempt: TaskUsage;
  totals: TaskUsage;
  error: LlmErrorEnvelope | null;
  exceeded: 'input_tokens' | 'output_tokens' | 'cost' | null;
}

export interface PeriodSpendSnapshot {
  period: 'daily';
  periodKey: string;
  capUsd: number;
  knownSpendUsd: number;
  unknownCostCalls: number;
  reservedUsd: number;
  remainingUsd: number;
  overshootUsd: number;
  capReached: boolean;
}

export interface CostRecord {
  costUsd?: number | null;
  costKnown: boolean;
}

export interface CostRecordResult {
  crossedCap: boolean;
  capReached: boolean;
  snapshot: PeriodSpendSnapshot;
}

export interface SpendReservation {
  id: number;
  reservedUsd: number;
}

export interface ReservationResult {
  ok: boolean;
  reservation?: SpendReservation;
  error?: LlmErrorEnvelope;
}

export interface PeriodTaskSpend {
  periodKey: string;
  knownSpendUsd: number;
  unknownCostCalls: number;
  taskCount: number;
}

export interface CostBudgetSupportInput {
  budget?: TaskBudget | null;
  costReporting?: boolean;
  pricing?: ModelPricing | null;
  model?: Pick<CatalogModel, 'pricing'> & { costReporting?: boolean };
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeTokenCount(value: number | null | undefined): number | null {
  if (!isFiniteNonNegative(value)) return null;
  return Math.round(value);
}

export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

export function estimateMessagesTokens(messages: readonly TaskMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += MESSAGE_OVERHEAD_TOKENS;
    total += estimateTextTokens(message.content);
    if (message.name) total += estimateTextTokens(message.name);
    if (message.toolCallId) total += estimateTextTokens(message.toolCallId);
    total += (message.images?.length ?? 0) * IMAGE_TOKEN_ESTIMATE;
  }
  return total;
}

export function resolveDeadlineMs(input: DeadlineInput): number {
  if (!isFiniteNonNegative(input.maxWallMs) || input.maxWallMs <= 0) {
    throw new RangeError('Task maxWallMs must be positive');
  }
  if (!Number.isFinite(input.acceptedAtMs)) {
    throw new RangeError('Task acceptedAtMs must be finite');
  }
  const explicitDeadline = Date.parse(input.deadlineAt);
  if (!Number.isFinite(explicitDeadline)) {
    throw new RangeError('Task deadlineAt must be a valid ISO timestamp');
  }
  return Math.min(explicitDeadline, input.acceptedAtMs + input.maxWallMs);
}

export function remainingWallMs(deadlineMs: number, nowMs: number): number {
  if (!Number.isFinite(deadlineMs)) return 0;
  return Math.max(0, deadlineMs - nowMs);
}

export function calculateCost(input: {
  inputTokens?: number | null;
  outputTokens?: number | null;
  reportedCostUsd?: number | null;
  pricing?: ModelPricing | null;
}): CostComputation {
  if (input.reportedCostUsd !== null && input.reportedCostUsd !== undefined) {
    if (isFiniteNonNegative(input.reportedCostUsd)) {
      return { costUsd: input.reportedCostUsd, costKnown: true };
    }
    return { costUsd: null, costKnown: false };
  }
  const inputTokens = normalizeTokenCount(input.inputTokens);
  const outputTokens = normalizeTokenCount(input.outputTokens);
  const pricing = input.pricing;
  if (!pricing || inputTokens === null || outputTokens === null) {
    return { costUsd: null, costKnown: false };
  }
  let inputCost = 0;
  if (inputTokens > 0) {
    if (!isFiniteNonNegative(pricing.inputPerMillion)) {
      return { costUsd: null, costKnown: false };
    }
    inputCost = (inputTokens / 1_000_000) * pricing.inputPerMillion;
  }
  let outputCost = 0;
  if (outputTokens > 0) {
    if (!isFiniteNonNegative(pricing.outputPerMillion)) {
      return { costUsd: null, costKnown: false };
    }
    outputCost = (outputTokens / 1_000_000) * pricing.outputPerMillion;
  }
  const total = inputCost + outputCost;
  if (!Number.isFinite(total)) return { costUsd: null, costKnown: false };
  return { costUsd: total, costKnown: true };
}

export function buildTaskUsage(
  report: ProviderUsageReport,
  pricing?: ModelPricing | null,
): TaskUsage {
  const inputTokens = normalizeTokenCount(report.inputTokens);
  const outputTokens = normalizeTokenCount(report.outputTokens);
  const reportedTotal = normalizeTokenCount(report.totalTokens);
  let totalTokens: number | null = reportedTotal;
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }
  const cost = calculateCost({
    inputTokens,
    outputTokens,
    reportedCostUsd: report.reportedCostUsd,
    pricing: pricing ?? null,
  });
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd: cost.costUsd,
    costKnown: cost.costKnown,
  };
}

function sumNullableCounts(values: readonly (number | null)[]): number | null {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
  }
  return total;
}

export function aggregateTaskUsage(usages: readonly TaskUsage[]): TaskUsage {
  if (usages.length === 0) {
    return {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      costUsd: null,
      costKnown: false,
    };
  }
  const inputTokens = sumNullableCounts(usages.map((usage) => usage.inputTokens));
  const outputTokens = sumNullableCounts(usages.map((usage) => usage.outputTokens));
  let totalTokens = sumNullableCounts(usages.map((usage) => usage.totalTokens));
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }
  const costKnown = usages.every((usage) => usage.costKnown && usage.costUsd !== null);
  const costUsd = costKnown ? usages.reduce((sum, usage) => sum + (usage.costUsd ?? 0), 0) : null;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd,
    costKnown,
  };
}

export function budgetRequiresKnownCost(budget?: TaskBudget | null): boolean {
  return budget?.maxCostUsd !== undefined && budget.maxCostUsd !== null;
}

function hasKnownPricing(pricing?: ModelPricing | null): boolean {
  return (
    !!pricing &&
    isFiniteNonNegative(pricing.inputPerMillion) &&
    isFiniteNonNegative(pricing.outputPerMillion)
  );
}

/** Routing predicate: a task with a cost budget may only run where cost is reported or priced. */
export function supportsCostBudget(input: CostBudgetSupportInput): boolean {
  if (!budgetRequiresKnownCost(input.budget)) return true;
  if (input.costReporting === true || input.model?.costReporting === true) return true;
  if (hasKnownPricing(input.pricing)) return true;
  return hasKnownPricing(input.model?.pricing);
}

export function localDayKey(nowMs: number): string {
  const date = new Date(nowMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export class TaskBudgetTracker {
  readonly deadlineMs: number;
  private readonly budget: TaskBudget;
  private readonly clock: () => number;
  private readonly pricing: ModelPricing | null;
  private inputTokensUsed = 0;
  private outputTokensUsed = 0;
  private costUsedUsd = 0;
  private costUnknown = false;
  private readonly attempts: TaskUsage[] = [];
  private permissionWaitMs = 0;

  constructor(options: TaskBudgetTrackerOptions) {
    if (!Number.isFinite(options.budget.maxWallMs) || options.budget.maxWallMs <= 0) {
      throw new RangeError('Task maxWallMs must be positive');
    }
    if (options.budget.maxWallMs > LLM_TASK_MAX_WALL_MS) {
      throw new RangeError('Task maxWallMs exceeds the hard limit');
    }
    if (options.budget.maxInputTokens !== undefined) {
      if (
        !Number.isInteger(options.budget.maxInputTokens) ||
        options.budget.maxInputTokens < 1 ||
        options.budget.maxInputTokens > LLM_TASK_MAX_TOKENS
      ) {
        throw new RangeError('Task maxInputTokens is out of bounds');
      }
    }
    if (options.budget.maxOutputTokens !== undefined) {
      if (
        !Number.isInteger(options.budget.maxOutputTokens) ||
        options.budget.maxOutputTokens < 1 ||
        options.budget.maxOutputTokens > LLM_TASK_MAX_TOKENS
      ) {
        throw new RangeError('Task maxOutputTokens is out of bounds');
      }
    }
    if (options.budget.maxCostUsd !== undefined) {
      if (
        !isFiniteNonNegative(options.budget.maxCostUsd) ||
        options.budget.maxCostUsd > LLM_TASK_MAX_COST_USD
      ) {
        throw new RangeError('Task maxCostUsd is out of bounds');
      }
    }
    this.clock = options.clock ?? Date.now;
    this.budget = options.budget;
    this.pricing = options.pricing ?? null;
    this.applyInitialUsage(options.initialUsage);
    const acceptedAtMs = options.acceptedAtMs ?? this.clock();
    this.deadlineMs = resolveDeadlineMs({
      deadlineAt: options.deadlineAt,
      maxWallMs: options.budget.maxWallMs,
      acceptedAtMs,
    });
  }

  private applyInitialUsage(initial: TaskUsage | undefined): void {
    if (!initial) return;
    this.attempts.push(initial);
    this.inputTokensUsed = initial.inputTokens ?? 0;
    this.outputTokensUsed = initial.outputTokens ?? 0;
    if (initial.costKnown && initial.costUsd !== null) this.costUsedUsd = initial.costUsd;
    else if (!initial.costKnown) this.costUnknown = true;
  }

  get permissionWaitDurationMs(): number {
    return this.permissionWaitMs;
  }

  get remainingInputTokens(): number | null {
    const cap = this.budget.maxInputTokens;
    return cap === undefined ? null : Math.max(0, cap - this.inputTokensUsed);
  }

  get remainingOutputTokens(): number | null {
    const cap = this.budget.maxOutputTokens;
    return cap === undefined ? null : Math.max(0, cap - this.outputTokensUsed);
  }

  remainingWallMs(nowMs = this.clock()): number {
    return remainingWallMs(this.deadlineMs, nowMs);
  }

  checkDeadline(nowMs = this.clock()): LlmErrorEnvelope | null {
    if (nowMs >= this.deadlineMs || !Number.isFinite(this.deadlineMs)) {
      return createLlmErrorEnvelope({
        code: 'llm_timeout',
        message: 'Task wall-clock deadline exceeded',
        retryable: false,
      });
    }
    return null;
  }

  /** Permission waits are wall-clock time; this records the duration for accounting. */
  recordPermissionWait(durationMs: number): LlmErrorEnvelope | null {
    if (!isFiniteNonNegative(durationMs)) {
      throw new RangeError('Permission wait duration must be non-negative and finite');
    }
    this.permissionWaitMs += durationMs;
    return this.checkDeadline();
  }

  async waitForPermission(
    wait: (remainingMs: number) => Promise<number>,
  ): Promise<LlmErrorEnvelope | null> {
    const remaining = this.remainingWallMs();
    if (remaining <= 0) return this.checkDeadline();
    const startedAt = this.clock();
    const elapsed = await wait(remaining);
    const duration = isFiniteNonNegative(elapsed) ? elapsed : this.clock() - startedAt;
    return this.recordPermissionWait(duration);
  }

  checkInputTokens(estimatedInputTokens: number): LlmErrorEnvelope | null {
    if (!isFiniteNonNegative(estimatedInputTokens)) {
      throw new RangeError('Input token estimate must be non-negative and finite');
    }
    const cap = this.budget.maxInputTokens;
    if (cap !== undefined && this.inputTokensUsed + Math.ceil(estimatedInputTokens) > cap) {
      return createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Input token budget exceeded',
        retryable: false,
        details: { limit: cap, used: this.inputTokensUsed },
      });
    }
    return null;
  }

  /** Refuses a dispatch when the output allowance is already fully consumed. */
  checkRemainingOutput(): LlmErrorEnvelope | null {
    const cap = this.budget.maxOutputTokens;
    if (cap !== undefined && this.outputTokensUsed >= cap) {
      return createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Output token budget exhausted',
        retryable: false,
        details: { limit: cap, used: this.outputTokensUsed },
      });
    }
    return null;
  }

  /** Refuses a dispatch when the task cost allowance is consumed or prior cost is unknown. */
  checkRemainingCost(): LlmErrorEnvelope | null {
    const cap = this.budget.maxCostUsd;
    if (cap === undefined) return null;
    if (this.costUnknown) {
      return createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Cost is unknown for a task with a cost budget',
        retryable: false,
        details: { limit: cap },
      });
    }
    if (this.costUsedUsd >= cap) {
      return createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Cost budget exhausted',
        retryable: false,
        details: { limit: cap, used: this.costUsedUsd },
      });
    }
    return null;
  }

  checkOutputTokens(outputTokens: number): LlmErrorEnvelope | null {
    if (!isFiniteNonNegative(outputTokens)) {
      throw new RangeError('Output token count must be non-negative and finite');
    }
    const cap = this.budget.maxOutputTokens;
    if (cap !== undefined && this.outputTokensUsed + Math.ceil(outputTokens) > cap) {
      return createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Output token budget exceeded',
        retryable: false,
        details: { limit: cap, used: this.outputTokensUsed },
      });
    }
    return null;
  }

  checkCost(costUsd: number): LlmErrorEnvelope | null {
    if (!isFiniteNonNegative(costUsd)) {
      throw new RangeError('Cost must be non-negative and finite');
    }
    const cap = this.budget.maxCostUsd;
    if (cap !== undefined && this.costUsedUsd + costUsd > cap) {
      return createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Cost budget exceeded',
        retryable: false,
        details: { limit: cap, used: this.costUsedUsd },
      });
    }
    return null;
  }

  recordAttemptUsage(
    report: ProviderUsageReport,
    options: RecordUsageOptions = {},
  ): UsageBudgetUpdate {
    const pricing = options.pricing === undefined ? this.pricing : options.pricing;
    const attempt = buildTaskUsage(report, pricing);
    this.attempts.push(attempt);

    const inputUsed = attempt.inputTokens ?? options.inputEstimateTokens ?? 0;
    const outputUsed = attempt.outputTokens ?? options.outputEstimateTokens ?? 0;
    this.inputTokensUsed += isFiniteNonNegative(inputUsed) ? Math.ceil(inputUsed) : 0;
    this.outputTokensUsed += isFiniteNonNegative(outputUsed) ? Math.ceil(outputUsed) : 0;

    let exceeded: UsageBudgetUpdate['exceeded'] = null;
    let error: LlmErrorEnvelope | null = null;
    if (
      this.budget.maxInputTokens !== undefined &&
      this.inputTokensUsed > this.budget.maxInputTokens
    ) {
      exceeded = 'input_tokens';
      error = createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Input token budget exceeded',
        retryable: false,
        details: { limit: this.budget.maxInputTokens, used: this.inputTokensUsed },
      });
    } else if (
      this.budget.maxOutputTokens !== undefined &&
      this.outputTokensUsed > this.budget.maxOutputTokens
    ) {
      exceeded = 'output_tokens';
      error = createLlmErrorEnvelope({
        code: 'llm_budget_exhausted',
        message: 'Output token budget exceeded',
        retryable: false,
        details: { limit: this.budget.maxOutputTokens, used: this.outputTokensUsed },
      });
    } else if (this.budget.maxCostUsd !== undefined) {
      if (!attempt.costKnown) {
        this.costUnknown = true;
        exceeded = 'cost';
        error = createLlmErrorEnvelope({
          code: 'llm_budget_exhausted',
          message: 'Cost is unknown for a task with a cost budget',
          retryable: false,
          details: { limit: this.budget.maxCostUsd },
        });
      } else if (attempt.costUsd !== null) {
        this.costUsedUsd += attempt.costUsd;
        if (this.costUsedUsd > this.budget.maxCostUsd) {
          exceeded = 'cost';
          error = createLlmErrorEnvelope({
            code: 'llm_budget_exhausted',
            message: 'Cost budget exceeded',
            retryable: false,
            details: { limit: this.budget.maxCostUsd, used: this.costUsedUsd },
          });
        }
      }
    }

    return {
      attempt,
      totals: this.totals(),
      error,
      exceeded,
    };
  }

  totals(): TaskUsage {
    const aggregate = aggregateTaskUsage(this.attempts);
    if (this.costUnknown) {
      return { ...aggregate, costUsd: null, costKnown: false };
    }
    return aggregate;
  }

  resetAttemptUsage(): void {
    this.inputTokensUsed = 0;
    this.outputTokensUsed = 0;
    this.costUsedUsd = 0;
    this.costUnknown = false;
    this.attempts.length = 0;
  }
}

/** Next output allowance for a dispatch; callers must reject zero before using it. */
export function outputTokenAllowance(
  tracker: TaskBudgetTracker,
  modelMaxTokens?: number,
): number | undefined {
  const remaining = tracker.remainingOutputTokens;
  if (remaining === null) return modelMaxTokens;
  return modelMaxTokens === undefined ? remaining : Math.min(remaining, modelMaxTokens);
}

export function sumTaskSpendForPeriod(
  tasks: readonly TaskRecord[],
  nowMs: number,
): PeriodTaskSpend {
  const periodKey = localDayKey(nowMs);
  let knownSpendUsd = 0;
  let unknownCostCalls = 0;
  let taskCount = 0;
  for (const task of tasks) {
    const timestamp = Date.parse(task.finishedAt ?? task.createdAt);
    if (!Number.isFinite(timestamp) || localDayKey(timestamp) !== periodKey) continue;
    if (!task.usage) continue;
    taskCount += 1;
    if (task.usage.costKnown && isFiniteNonNegative(task.usage.costUsd)) {
      knownSpendUsd += task.usage.costUsd;
    } else {
      unknownCostCalls += 1;
    }
  }
  return { periodKey, knownSpendUsd, unknownCostCalls, taskCount };
}

export interface PeriodSpendTrackerOptions {
  config: SpendingCapConfig;
  clock?: () => number;
  maxReservations?: number;
}

/** Daily local-calendar spending cap with optional bounded in-flight reservations. */
export class PeriodSpendTracker {
  private readonly clock: () => number;
  private readonly maxReservations: number;
  private readonly reservations = new Map<number, number>();
  private nextReservationId = 1;
  private reservedUsd = 0;
  private periodKey: string;
  private knownSpendUsd = 0;
  private unknownCostCalls = 0;
  private config: SpendingCapConfig;

  constructor(options: PeriodSpendTrackerOptions) {
    this.clock = options.clock ?? Date.now;
    this.config = this.validateConfig(options.config);
    const maxReservations = options.maxReservations ?? DEFAULT_MAX_RESERVATIONS;
    if (!Number.isInteger(maxReservations) || maxReservations < 1) {
      throw new RangeError('PeriodSpendTracker maxReservations must be a positive integer');
    }
    this.maxReservations = maxReservations;
    this.periodKey = localDayKey(this.clock());
  }

  private validateConfig(config: SpendingCapConfig): SpendingCapConfig {
    if (config.period !== 'daily') {
      throw new RangeError('Spending cap period must be daily');
    }
    if (!isFiniteNonNegative(config.capUsd) || config.capUsd > LLM_TASK_MAX_COST_USD) {
      throw new RangeError('Spending cap capUsd is out of bounds');
    }
    return { period: config.period, capUsd: config.capUsd };
  }

  private rollover(nowMs: number): void {
    const key = localDayKey(nowMs);
    if (key === this.periodKey) return;
    this.periodKey = key;
    this.knownSpendUsd = 0;
    this.unknownCostCalls = 0;
    this.reservations.clear();
    this.reservedUsd = 0;
  }

  get capUsd(): number {
    return this.config.capUsd;
  }

  snapshot(nowMs = this.clock()): PeriodSpendSnapshot {
    this.rollover(nowMs);
    const remainingUsd = Math.max(0, this.config.capUsd - this.knownSpendUsd);
    return {
      period: 'daily',
      periodKey: this.periodKey,
      capUsd: this.config.capUsd,
      knownSpendUsd: this.knownSpendUsd,
      unknownCostCalls: this.unknownCostCalls,
      reservedUsd: this.reservedUsd,
      remainingUsd,
      overshootUsd: Math.max(0, this.knownSpendUsd - this.config.capUsd),
      capReached: this.knownSpendUsd >= this.config.capUsd,
    };
  }

  canStart(nowMs = this.clock()): boolean {
    this.rollover(nowMs);
    const snapshot = this.snapshot(nowMs);
    return this.knownSpendUsd + this.reservedUsd < snapshot.capUsd;
  }

  checkCanStart(nowMs = this.clock()): LlmErrorEnvelope | null {
    if (this.canStart(nowMs)) return null;
    const snapshot = this.snapshot(nowMs);
    return createLlmErrorEnvelope({
      code: 'llm_budget_exhausted',
      message: 'Daily spending cap reached',
      retryable: false,
      details: {
        capUsd: snapshot.capUsd,
        knownSpendUsd: snapshot.knownSpendUsd,
        reservedUsd: snapshot.reservedUsd,
      },
    });
  }

  setCap(capUsd: number, nowMs = this.clock()): PeriodSpendSnapshot {
    this.config = this.validateConfig({ period: this.config.period, capUsd });
    this.rollover(nowMs);
    return this.snapshot(nowMs);
  }

  recordCost(record: CostRecord, nowMs = this.clock()): CostRecordResult {
    this.rollover(nowMs);
    const wasReached = this.knownSpendUsd >= this.config.capUsd;
    if (record.costKnown && isFiniteNonNegative(record.costUsd)) {
      this.knownSpendUsd += record.costUsd;
    } else {
      this.unknownCostCalls += 1;
    }
    const capReached = this.knownSpendUsd >= this.config.capUsd;
    return {
      crossedCap: !wasReached && capReached,
      capReached,
      snapshot: this.snapshot(nowMs),
    };
  }

  reserve(maxCostUsd: number | null | undefined, nowMs = this.clock()): ReservationResult {
    this.rollover(nowMs);
    if (this.knownSpendUsd >= this.config.capUsd) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'llm_budget_exhausted',
          message: 'Daily spending cap reached',
          retryable: false,
        }),
      };
    }
    if (this.reservations.size >= this.maxReservations) {
      return {
        ok: false,
        error: createLlmErrorEnvelope({
          code: 'queue_full',
          message: 'Spending reservation capacity reached',
          retryable: true,
        }),
      };
    }
    const reservedUsd = isFiniteNonNegative(maxCostUsd) ? maxCostUsd : 0;
    if (this.knownSpendUsd + this.reservedUsd + reservedUsd >= this.config.capUsd) {
      if (this.knownSpendUsd + this.reservedUsd >= this.config.capUsd) {
        return {
          ok: false,
          error: createLlmErrorEnvelope({
            code: 'llm_budget_exhausted',
            message: 'Daily spending cap reached',
            retryable: false,
          }),
        };
      }
    }
    const id = this.nextReservationId;
    this.nextReservationId += 1;
    this.reservations.set(id, reservedUsd);
    this.reservedUsd += reservedUsd;
    return { ok: true, reservation: { id, reservedUsd } };
  }

  settle(reservationId: number, record: CostRecord, nowMs = this.clock()): CostRecordResult {
    const reserved = this.reservations.get(reservationId);
    if (reserved !== undefined) {
      this.reservations.delete(reservationId);
      this.reservedUsd = Math.max(0, this.reservedUsd - reserved);
    }
    return this.recordCost(record, nowMs);
  }

  rebuildFromTasks(tasks: readonly TaskRecord[], nowMs = this.clock()): PeriodSpendSnapshot {
    this.rollover(nowMs);
    const spend = sumTaskSpendForPeriod(tasks, nowMs);
    this.knownSpendUsd = spend.knownSpendUsd;
    this.unknownCostCalls = spend.unknownCostCalls;
    return this.snapshot(nowMs);
  }

  /** Replaces in-memory totals from the durable period ledger before admission checks. */
  syncPeriodTotals(
    totals: { knownSpendUsd: number; unknownCostCalls: number },
    nowMs = this.clock(),
  ): PeriodSpendSnapshot {
    if (
      !isFiniteNonNegative(totals.knownSpendUsd) ||
      !isFiniteNonNegative(totals.unknownCostCalls)
    ) {
      throw new RangeError('Period totals must be non-negative and finite');
    }
    this.rollover(nowMs);
    this.knownSpendUsd = totals.knownSpendUsd;
    this.unknownCostCalls = totals.unknownCostCalls;
    return this.snapshot(nowMs);
  }
}
