// Model attempt execution: provider iterations, tool calls and messages, and structured output
// validation/repair. Uses the attempt owner for cancellation, budgets, audit and usage.

import type {
  CatalogModel,
  JsonSchema,
  JsonValue,
  LlmErrorEnvelope,
  ProviderCapabilities,
  TaskImage,
  TaskRecord,
  TaskResult,
  ToolCall,
  ToolCallSummary,
  ToolCategory,
  ToolDefinition,
  ToolPolicy,
  ToolRef,
  ToolResult,
  ToolSourceRef,
} from '@ophinion/protocol/llm';
import { GatewayError } from './errors.js';
import type { PermissionDecision } from './permissions.js';
import type { TaskToolkit, TaskToolkitEntry } from './tools.js';
import { createToolErrorResult, policyPreapprovesTool, truncateToolText } from './tools.js';
import { StructuredOutputSession } from './structured-output.js';
import { outputTokenAllowance, type TaskBudgetTracker } from './usage.js';
import type { AttemptPermissionAuthorizer, TaskExecution } from './task-execution.js';
import {
  finalResultText,
  gatewayErrorFromEnvelope,
  nowIso,
  permissionTimeoutErrorCode,
  raceWithAbort,
} from './task-execution.js';
import type {
  CanonicalMessage,
  GenerateOptions,
  ProviderClient,
  ProviderEvent,
  ProviderRequest,
  ProviderResponse,
} from './providers/types.js';

function messageForToolCall(
  call: ToolCall,
  result: ToolResult,
): {
  role: 'tool';
  content: string;
  toolCallId: string;
  name: string;
  isError?: boolean;
  images?: TaskImage[];
} {
  const prefix = result.isError && result.errorCode !== undefined ? `[${result.errorCode}] ` : '';
  return {
    role: 'tool',
    content: `${prefix}${result.content}`,
    toolCallId: call.id,
    name: call.name,
    ...(result.isError ? { isError: true } : {}),
    ...(result.image
      ? { images: [{ mimeType: result.image.mimeType, dataBase64: result.image.dataBase64 }] }
      : {}),
  };
}

function isTutorEffect(toolkit: TaskToolkit | null, call: ToolCall): boolean {
  const name = toolkit?.entryFor(call.name)?.tool.name;
  return name === 'learning.present' || name === 'learning.propose_assessment';
}

function toolResultStatus(result: ToolResult): 'succeeded' | 'denied' | 'failed' {
  if (!result.isError) return 'succeeded';
  if (result.errorCode === 'permission_denied' || result.errorCode === 'unauthorized')
    return 'denied';
  return 'failed';
}

export interface StructuredValidationOptions {
  schema: JsonSchema;
  tracker: TaskBudgetTracker;
  initial: string | JsonValue;
  clock: () => number;
  generateRepair: (prompt: string) => Promise<string | JsonValue>;
  toGatewayError: (error: unknown) => GatewayError;
  repairBudgetError?: () => LlmErrorEnvelope | null;
}

export async function validateStructuredOutput(
  options: StructuredValidationOptions,
): Promise<JsonValue> {
  const { schema, tracker } = options;
  const session = new StructuredOutputSession({
    schema,
    budget: { checkDeadline: () => tracker.checkDeadline() },
    deadlineMs: tracker.deadlineMs,
    clock: options.clock,
    canRepair: () => !tracker.checkDeadline() && tracker.remainingWallMs() > 0,
    ...(options.repairBudgetError !== undefined
      ? { repairBudgetError: options.repairBudgetError }
      : {}),
  });
  const result = await session.produce(options.initial, async (input) => {
    const output = await options.generateRepair(input.prompt);
    return output;
  });
  if (!result.ok) throw options.toGatewayError(result.error);
  return result.value;
}

export interface ModelToolLoopOptions {
  record: TaskRecord;
  execution: TaskExecution;
  client: ProviderClient;
  model: CatalogModel;
  capabilities: ProviderCapabilities;
  policy: ToolPolicy;
  toolkit: TaskToolkit | null;
  maxToolCalls: number;
  toolTimeoutMs: number;
  resultCapBytes: number;
  clock: () => number;
  redact: (text: string) => string;
  report: (operation: string, error: unknown, taskId?: string) => void;
  authorizePermission: AttemptPermissionAuthorizer;
  ensureWorkspaceQuota: () => Promise<void>;
  toGatewayError: (error: unknown) => GatewayError;
  /** Optional live authorization checked before each continuation and tool execution. */
  authorizationCheck?: () => boolean;
}

export class ModelToolLoop {
  private readonly options: ModelToolLoopOptions;

  constructor(options: ModelToolLoopOptions) {
    this.options = options;
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  async run(): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const { record, execution, client, model, capabilities, policy, toolkit, clock } = this.options;
    const tracker = execution.createBudgetTracker(model);
    const pricing = execution.pricingFor(model);
    const messages: CanonicalMessage[] = record.request.messages.map((message) => ({
      ...message,
    }));
    const schema = record.request.responseSchema;
    if (schema) this.appendStructuredInstruction(messages, schema, capabilities);
    const definitions: ToolDefinition[] =
      toolkit && capabilities.toolCalling ? toolkit.definitions() : [];
    const responseSchema = schema && capabilities.structuredOutput ? schema : undefined;
    let outputText = '';
    let lastResponse: ProviderResponse | null = null;
    const maxTurns = this.options.maxToolCalls + 1;
    const signal = execution.signal;
    providerLoop: for (let turn = 0; turn < maxTurns; turn += 1) {
      this.assertAuthorized();
      const callId = await execution.beginDispatch(tracker, messages, 'turn');
      const maxOutputTokens = outputTokenAllowance(tracker, model.maxOutputTokens);
      const request: ProviderRequest = {
        model: model.id,
        messages,
        ...(responseSchema !== undefined ? { responseSchema } : {}),
        ...(definitions.length > 0 ? { tools: definitions } : {}),
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(capabilities.streaming ? { stream: true } : {}),
      };
      const response = await raceWithAbort(
        client.generate(request, this.generateOptions(signal)),
        signal,
        () => execution.abortError(),
        (error) => this.options.report('provider-late-error', error, record.id),
      );
      lastResponse = response;
      if (response.toolCalls.length === 0 || response.text.length > 0) {
        outputText = response.text;
      }
      if (response.text.length > 0 || response.toolCalls.length > 0) {
        execution.markOutputEmitted();
      }
      await execution.recordProviderUsage(tracker, response.usage, pricing, callId);
      this.assertAuthorized();
      if (response.toolCalls.length === 0) break;
      const terminal =
        record.request.chat?.tutor !== undefined &&
        response.toolCalls.some((call) => isTutorEffect(toolkit, call));
      if (terminal && response.toolCalls.length !== 1) {
        throw new GatewayError({
          code: 'provider_protocol_error',
          message: 'A tutor presentation or assessment must be the only call in its response.',
        });
      }
      messages.push({
        role: 'assistant',
        content: response.text,
        toolCalls: response.toolCalls,
      });
      for (const call of response.toolCalls) {
        this.assertAuthorized();
        if (execution.toolCalls.total >= this.options.maxToolCalls) {
          throw new GatewayError({
            code: 'llm_tool_limit',
            message: `Tool call limit of ${this.options.maxToolCalls} reached`,
            details: { limit: this.options.maxToolCalls },
          });
        }
        const toolResult = await this.executeToolCall(
          toolkit as TaskToolkit,
          call,
          policy,
          tracker,
        );
        if (
          toolResult.isError &&
          toolResult.errorCode === 'unauthorized' &&
          this.options.authorizationCheck !== undefined &&
          !this.options.authorizationCheck()
        ) {
          this.assertAuthorized();
        }
        execution.markToolCalled();
        await this.options.ensureWorkspaceQuota();
        if (terminal && !toolResult.isError) {
          // The committed effect is the reply. A learner response starts a new bounded task.
          this.assertAuthorized();
          outputText = response.text;
          break providerLoop;
        }
        messages.push(messageForToolCall(call, toolResult));
      }
    }
    if (!lastResponse) {
      throw new GatewayError({
        code: 'provider_protocol_error',
        message: 'Provider returned no response',
      });
    }
    let structured: JsonValue | undefined;
    if (schema) {
      const initial = lastResponse.structured !== undefined ? lastResponse.structured : outputText;
      structured = await validateStructuredOutput({
        schema,
        tracker,
        initial,
        clock,
        toGatewayError: this.options.toGatewayError,
        repairBudgetError: () => tracker.checkRemainingOutput() ?? tracker.checkRemainingCost(),
        generateRepair: async (prompt) => {
          this.assertAuthorized();
          const repairMessages = [...messages, { role: 'user' as const, content: prompt }];
          const callId = await execution.beginDispatch(tracker, repairMessages, 'repair');
          const repairMaxOutputTokens = outputTokenAllowance(tracker, model.maxOutputTokens);
          const repairRequest: ProviderRequest = {
            model: model.id,
            messages: repairMessages,
            ...(responseSchema !== undefined ? { responseSchema } : {}),
            ...(repairMaxOutputTokens !== undefined
              ? { maxOutputTokens: repairMaxOutputTokens }
              : {}),
            ...(capabilities.streaming ? { stream: true } : {}),
          };
          const repaired = await raceWithAbort(
            client.generate(repairRequest, this.generateOptions(signal)),
            signal,
            () => execution.abortError(),
            (error) => this.options.report('provider-repair-late-error', error, record.id),
          );
          await execution.recordProviderUsage(tracker, repaired.usage, pricing, callId);
          let repairedText = repaired.text;
          if (repairedText.length === 0 && repaired.structured !== undefined) {
            repairedText = JSON.stringify(repaired.structured);
          }
          if (repairedText.length > 0) outputText = repairedText;
          return repaired.structured !== undefined ? repaired.structured : repaired.text;
        },
      });
    }
    const text = finalResultText(outputText, structured);
    const result: TaskResult = {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: tracker.totals(),
    };
    return { result, usage: result.usage };
  }

  private assertAuthorized(): void {
    if (this.options.authorizationCheck !== undefined && !this.options.authorizationCheck()) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Tutor access is no longer authorized',
      });
    }
  }

  private generateOptions(signal: AbortSignal): GenerateOptions {
    if (!this.options.capabilities.streaming) return { signal };
    return {
      signal,
      onEvent: (event: ProviderEvent) => this.handleProviderEvent(event),
    };
  }

  private handleProviderEvent(event: ProviderEvent): void {
    if (event.type === 'output_delta') {
      this.options.execution.emitContentDelta('text', event.text);
      return;
    }
    if (event.type === 'reasoning_delta' && this.options.capabilities.reasoningStream === true) {
      this.options.execution.emitContentDelta('reasoning', event.text);
    }
  }

  private appendStructuredInstruction(
    messages: CanonicalMessage[],
    schema: JsonSchema,
    capabilities: ProviderCapabilities,
  ): void {
    if (capabilities.structuredOutput) return;
    messages.push({
      role: 'system',
      content: `Respond with a single JSON value matching this JSON Schema and no surrounding text: ${JSON.stringify(schema).slice(0, 16_384)}`,
    });
  }

  private async executeToolCall(
    toolkit: TaskToolkit,
    call: ToolCall,
    policy: ToolPolicy,
    tracker: TaskBudgetTracker,
  ): Promise<ToolResult> {
    const { execution, clock } = this.options;
    const startMs = clock();
    const startedAt = nowIso(clock);
    const entry = toolkit.entryFor(call.name);
    const source: ToolSourceRef = entry?.tool.source ?? { kind: 'core' };
    const category: ToolCategory = entry?.tool.category ?? 'other';
    const finish = (result: ToolResult, status: ToolCallSummary['status']): ToolResult => {
      execution.auditToolCall(
        {
          callId: call.id,
          name: call.name,
          source,
          category,
          durationMs: Math.max(0, clock() - startMs),
          status,
        },
        startedAt,
      );
      return result;
    };
    execution.throwIfAborted();
    if (!entry) {
      const resolved = await toolkit.execute(call, { signal: execution.signal });
      return finish(resolved, toolResultStatus(resolved));
    }
    const validation = entry.tool.validateArguments(call.arguments);
    if (!validation.valid) {
      return finish(
        createToolErrorResult(
          call.id,
          'invalid_request',
          this.options.redact(validation.message ?? 'Invalid tool arguments'),
        ),
        'failed',
      );
    }
    const decision = await this.authorizeToolPermission(entry, call, policy, tracker);
    if (decision.decision === 'deny') {
      if (
        decision.reason === 'permission_timeout' ||
        decision.reason === 'deadline' ||
        decision.reason === 'cancelled'
      ) {
        const code = permissionTimeoutErrorCode(decision.reason);
        throw new GatewayError({ code, message: decision.message });
      }
      return finish(
        createToolErrorResult(
          call.id,
          'permission_denied',
          this.options.redact(decision.message || 'Permission denied'),
        ),
        'denied',
      );
    }
    execution.throwIfAborted();
    const result = await toolkit.execute(call, {
      signal: execution.signal,
      timeoutMs: Math.max(1, Math.min(this.options.toolTimeoutMs, tracker.remainingWallMs())),
    });
    const bounded =
      result.content.length > this.options.resultCapBytes
        ? {
            ...result,
            content: truncateToolText(result.content, this.options.resultCapBytes).content,
            truncated: true,
          }
        : result;
    return finish(bounded, toolResultStatus(bounded));
  }

  private async authorizeToolPermission(
    entry: TaskToolkitEntry,
    call: ToolCall,
    policy: ToolPolicy,
    tracker: TaskBudgetTracker,
  ): Promise<PermissionDecision> {
    const { execution, clock } = this.options;
    if (policyPreapprovesTool(policy, entry.tool, entry.wireName)) {
      return { decision: 'allow', scope: 'once', via: 'preapproved' };
    }
    const ref: ToolRef =
      entry.tool.source.kind === 'mcp'
        ? { kind: 'mcp', server: entry.tool.source.serverId, tool: entry.tool.name }
        : { kind: 'tool', name: entry.tool.name };
    const started = clock();
    const decision = await this.options.authorizePermission({
      source: entry.tool.source,
      tool: ref,
      wireName: entry.wireName,
      category: entry.tool.category,
      arguments: call.arguments,
      policy,
      tracker,
      signal: execution.signal,
    });
    if (execution.permissionRequested) {
      const waitError = tracker.recordPermissionWait(Math.max(0, clock() - started));
      if (waitError && decision.decision === 'allow') throw gatewayErrorFromEnvelope(waitError);
    }
    return decision;
  }
}
