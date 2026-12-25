import { join } from 'node:path';
import {
  type JsonObject,
  type JsonValue,
  type LlmErrorEnvelope,
  type ProviderCapabilities,
  type TaskUsage,
} from '@ophinion/protocol/llm/descriptor';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  CanonicalEventCollector,
  HarnessInvocationError,
  boundOutputDelta,
  createRequestIdFactory,
  emptyTaskUsage,
  failedAdapterRunResult,
  finalizeHarnessAdapterRun,
  firstNumber,
  firstString,
  handleHarnessPermission,
  isRecord,
  mapHarnessErrorText,
  parseHarnessToolIdentity,
  probeHarnessExecutable,
  resolveHarnessCommand,
  resolveHarnessModel,
  runHarnessStream,
  supportsMinimumVersion,
  updateTaskUsage,
  type HarnessAdapter,
  type HarnessAdapterConfigBase,
  type HarnessAdapterRunResult,
  type HarnessInvocation,
  type HarnessProbeDeps,
  type HarnessProbeResult,
  type HarnessRunDeps,
  type HarnessRunResult,
  type HarnessRunTask,
  type HarnessStreamControl,
  type ParsedHarnessTool,
} from './harness-process.js';

export type ClaudeCodeAdapterConfig = HarnessAdapterConfigBase;

const CLAUDE_BASE_ARGS = [
  '--print',
  '--output-format',
  'stream-json',
  '--input-format',
  'stream-json',
  '--verbose',
  '--include-partial-messages',
] as const;

const CLAUDE_MINIMUM_MCP_VERSION = '1.0.0';

function readUsage(event: JsonObject): TaskUsage {
  const message = isRecord(event.message) ? event.message : undefined;
  let usage = isRecord(event.usage) ? event.usage : undefined;
  if (!usage && message && isRecord(message.usage)) usage = message.usage;
  if (!usage) return emptyTaskUsage();
  const cost = firstNumber(event, 'total_cost_usd', 'cost_usd');
  return updateTaskUsage(emptyTaskUsage(), {
    inputTokens: firstNumber(usage, 'input_tokens'),
    outputTokens: firstNumber(usage, 'output_tokens'),
    totalTokens: firstNumber(usage, 'total_tokens'),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  });
}

function interpretClaudeAuth(result: HarnessRunResult): 'authenticated' | 'unauthenticated' | null {
  if (result.spawnErrorCode !== undefined) return null;
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (result.exitCode !== 0 || result.error !== null) {
    if (text.includes('not authenticated') || text.includes('login') || result.exitCode !== 0) {
      return 'unauthenticated';
    }
    return null;
  }
  if (/"loggedin"\s*:\s*true/.test(text) || text.includes('logged in')) return 'authenticated';
  if (/"loggedin"\s*:\s*false/.test(text) || text.includes('not logged in')) {
    return 'unauthenticated';
  }
  if (text.includes('authenticated') && !text.includes('unauthenticated')) return 'authenticated';
  return null;
}

function claudeCapabilities(config: ClaudeCodeAdapterConfig): ProviderCapabilities {
  return {
    structuredOutput: false,
    streaming: true,
    reasoningStream: true,
    vision: false,
    toolCalling: false,
    harnessTools: true,
    coreMcpTools: true,
    webTools: false,
    toolCategories: ['web', 'shell', 'files', 'mcp', 'other'],
    permissionTiers: config.hostConsent
      ? ['no_tools', 'workspace', 'host']
      : ['no_tools', 'workspace'],
    usageReporting: true,
    costReporting: true,
    modelDiscovery: false,
  };
}

function preapprovedToolNames(task: HarnessRunTask): string[] {
  const names: string[] = [];
  const internalServer = task.mcpEndpoint?.serverName ?? 'ophinion';
  for (const ref of task.preapproved) {
    if (ref.kind === 'mcp') {
      names.push(`mcp__${ref.server}__${ref.tool}`);
    } else {
      names.push(ref.name);
      if (task.mcpEndpoint) names.push(`mcp__${internalServer}__${ref.name}`);
    }
  }
  return [...new Set(names)];
}

function buildMcpConfig(endpoint: { url: string; token: string; serverName?: string }): string {
  const serverName = endpoint.serverName ?? 'ophinion';
  return `${JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          type: 'http',
          url: endpoint.url,
          headers: { Authorization: `Bearer ${endpoint.token}` },
        },
      },
    },
    null,
    2,
  )}\n`;
}

export function createClaudeCodeAdapter(config: ClaudeCodeAdapterConfig = {}): HarnessAdapter {
  const command = resolveHarnessCommand(config, 'claude');
  const model = resolveHarnessModel(config);

  // eslint-disable-next-line sonarjs/cognitive-complexity -- tier and grant flag mapping
  const buildInvocation = (task: HarnessRunTask): HarnessInvocation => {
    if (task.tier === 'host' && !config.hostConsent) {
      throw new HarnessInvocationError(
        'unauthorized',
        'Claude Code host permission tier requires explicit consent',
      );
    }
    const args: string[] = [...CLAUDE_BASE_ARGS];
    const taskModel = task.model ?? model;
    if (taskModel !== undefined) args.push('--model', taskModel);

    if (task.tier === 'no_tools') {
      args.push('--tools', '');
    } else if (task.tier === 'workspace') {
      args.push('--permission-mode', 'acceptEdits');
    } else {
      args.push('--permission-mode', 'bypassPermissions');
    }

    const allowed = task.tier === 'no_tools' ? [] : preapprovedToolNames(task);
    if (task.tier !== 'no_tools' && task.network) {
      allowed.push('WebFetch', 'WebSearch');
    }
    for (const tool of new Set(allowed)) {
      args.push('--allowedTools', tool);
    }
    if (task.tier !== 'no_tools' && !task.network) {
      args.push('--disallowedTools', 'WebFetch', '--disallowedTools', 'WebSearch');
    }

    const files: { path: string; content: string; mode?: number }[] = [];
    if (task.mcpEndpoint && task.tier !== 'no_tools') {
      const configPath = join(task.cwd, '.ophinion-mcp.json');
      files.push({
        path: configPath,
        content: buildMcpConfig(task.mcpEndpoint),
        mode: 0o600,
      });
      args.push('--mcp-config', configPath);
    }
    if (config.extraArgs) args.push(...config.extraArgs);

    const promptLine = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: task.prompt },
    });
    const timeoutMs = task.timeoutMs ?? config.timeoutMs;
    return {
      command,
      args,
      cwd: task.cwd,
      stdin: `${promptLine}\n`,
      closeStdin: false,
      files,
      ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
      ...(task.envOverrides !== undefined ? { envOverrides: task.envOverrides } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(config.killGraceMs !== undefined ? { killGraceMs: config.killGraceMs } : {}),
    };
  };

  const run = async (
    task: HarnessRunTask,
    deps: HarnessRunDeps = {},
  ): Promise<HarnessAdapterRunResult> => {
    let invocation: HarnessInvocation;
    try {
      invocation = buildInvocation(task);
    } catch (error) {
      if (error instanceof HarnessInvocationError) {
        return failedAdapterRunResult(
          createLlmErrorEnvelope({ code: error.code, message: error.message }),
        );
      }
      throw error;
    }
    const collector = new CanonicalEventCollector(deps.maxCanonicalEvents, deps.onCanonicalEvent);
    const nextPermissionId = createRequestIdFactory('claude-permission');
    const starts = new Map<
      string,
      { name: string; identity: ParsedHarnessTool; startedAt: number }
    >();
    const countedCalls = new Set<string>();
    const outputParts: string[] = [];
    let toolCallCount = 0;
    let final: { text: string; structured?: JsonValue } | null = null;
    let usage: TaskUsage = emptyTaskUsage();
    let explicitError: LlmErrorEnvelope | null = null;
    let generatedCallId = 0;
    let partialTextSeen = false;

    const handlePermissionEvent = async (
      wireName: string,
      input: unknown,
      requestId: string | undefined,
      control: HarnessStreamControl,
    ): Promise<void> => {
      const outcome = await handleHarnessPermission(
        {
          ...(requestId !== undefined ? { requestId } : {}),
          wireName,
          arguments: input,
        },
        {
          ...(deps.permissionHandler !== undefined ? { handler: deps.permissionHandler } : {}),
          collector,
          ...(deps.reporter !== undefined ? { reporter: deps.reporter } : {}),
          secrets: task.mcpEndpoint ? [task.mcpEndpoint.token] : [],
          nextRequestId: nextPermissionId,
        },
      );
      const behavior = outcome.decision === 'allow' ? 'allow' : 'deny';
      control.writeLine(
        JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: outcome.requestId,
            response: {
              behavior,
              ...(behavior === 'deny'
                ? { message: outcome.message ?? 'Permission denied by policy' }
                : {}),
            },
          },
        }),
      );
    };

    // eslint-disable-next-line sonarjs/cognitive-complexity -- assistant content variant parsing
    const handleAssistant = (event: JsonObject, control: HarnessStreamControl): void => {
      const message = isRecord(event.message) ? event.message : undefined;
      const content = message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          if (partialTextSeen) continue;
          const delta = boundOutputDelta(block.text);
          outputParts.push(delta.delta);
          collector.push({
            type: 'output',
            delta: delta.delta,
            ...(delta.truncated ? { truncated: true } : {}),
          });
          continue;
        }
        if (block.type === 'tool_use') {
          generatedCallId += 1;
          const callId = firstString(block, 'id') ?? `tool-${generatedCallId}`;
          const name = firstString(block, 'name') ?? 'unknown_tool';
          const identity = parseHarnessToolIdentity(name);
          starts.set(callId, { name, identity, startedAt: control.clock() });
          if (!countedCalls.has(callId)) {
            countedCalls.add(callId);
            toolCallCount += 1;
          }
          collector.push({
            type: 'tool_call_started',
            callId,
            name,
            source: identity.source,
            category: identity.category,
          });
        }
      }
      partialTextSeen = false;
    };

    const handleUser = (event: JsonObject, control: HarnessStreamControl): void => {
      const message = isRecord(event.message) ? event.message : undefined;
      const content = message?.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (!isRecord(block) || block.type !== 'tool_result') continue;
        const callId = firstString(block, 'tool_use_id') ?? `tool-result-${generatedCallId}`;
        const start = starts.get(callId);
        const name = start?.name ?? firstString(block, 'name') ?? 'unknown_tool';
        const identity = start?.identity ?? parseHarnessToolIdentity(name);
        if (!countedCalls.has(callId)) {
          countedCalls.add(callId);
          toolCallCount += 1;
        }
        collector.push({
          type: 'tool_call_finished',
          callId,
          name,
          source: identity.source,
          category: identity.category,
          durationMs: Math.max(0, control.clock() - (start?.startedAt ?? control.clock())),
          status: block.is_error === true ? 'failed' : 'succeeded',
        });
      }
    };

    const handleStreamEvent = (event: JsonObject): void => {
      const streamEvent = isRecord(event.event) ? event.event : undefined;
      if (!streamEvent) return;
      const streamType = firstString(streamEvent, 'type');
      if (streamType === 'message_start') {
        partialTextSeen = false;
        return;
      }
      if (streamType !== 'content_block_delta') return;
      const delta = isRecord(streamEvent.delta) ? streamEvent.delta : undefined;
      if (!delta) return;
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
        partialTextSeen = true;
        const bounded = boundOutputDelta(delta.text);
        outputParts.push(bounded.delta);
        collector.push({
          type: 'output',
          delta: bounded.delta,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
        return;
      }
      if (
        delta.type === 'thinking_delta' &&
        typeof delta.thinking === 'string' &&
        delta.thinking.length > 0
      ) {
        const bounded = boundOutputDelta(delta.thinking);
        collector.push({
          type: 'reasoning',
          delta: bounded.delta,
          ...(bounded.truncated ? { truncated: true } : {}),
        });
      }
    };

    // eslint-disable-next-line sonarjs/cognitive-complexity -- stream-json event dispatch
    const onEvent = (event: JsonObject, control: HarnessStreamControl): void | Promise<void> => {
      const type = firstString(event, 'type');
      if (type === 'stream_event') {
        handleStreamEvent(event);
        return;
      }
      if (type === 'assistant') {
        handleAssistant(event, control);
        return;
      }
      if (type === 'user') {
        handleUser(event, control);
        return;
      }
      if (type === 'control_request') {
        const request = isRecord(event.request) ? event.request : undefined;
        if (!request) return;
        if (request.subtype !== 'can_use_tool') return;
        const wireName =
          firstString(request, 'tool_name', 'name') ?? firstString(event, 'tool_name');
        if (!wireName) return;
        const requestId =
          firstString(request, 'request_id', 'requestId') ?? firstString(event, 'request_id');
        return handlePermissionEvent(
          wireName,
          request.input ?? request.arguments,
          requestId,
          control,
        );
      }
      if (type === 'permission_request') {
        const wireName = firstString(event, 'tool_name', 'name', 'tool');
        if (!wireName) return;
        return handlePermissionEvent(
          wireName,
          event.input ?? event.arguments,
          firstString(event, 'request_id', 'id'),
          control,
        );
      }
      if (type === 'result') {
        if (event.is_error === true) {
          const text = firstString(event, 'result', 'error') ?? 'Claude Code reported an error';
          explicitError = mapHarnessErrorText(text);
        } else {
          const text = firstString(event, 'result') ?? outputParts.join('');
          const structured = event.structured_output;
          final = {
            text,
            ...(structured !== undefined ? { structured: structured as JsonValue } : {}),
          };
          collector.push({
            type: 'final',
            text,
            ...(structured !== undefined ? { structured: structured as JsonValue } : {}),
          });
        }
        const eventUsage = readUsage(event);
        if (
          eventUsage.inputTokens !== null ||
          eventUsage.outputTokens !== null ||
          eventUsage.costUsd !== null
        ) {
          usage = updateTaskUsage(usage, {
            inputTokens: eventUsage.inputTokens,
            outputTokens: eventUsage.outputTokens,
            totalTokens: eventUsage.totalTokens,
            costUsd: eventUsage.costUsd,
          });
          collector.push({ type: 'usage', usage });
        }
        control.closeStdin();
        return;
      }
      if (type === 'error') {
        const text = firstString(event, 'message', 'error') ?? 'Claude Code reported an error';
        explicitError = mapHarnessErrorText(text);
      }
    };

    const { processResult } = await runHarnessStream(invocation, deps, { onEvent });
    return finalizeHarnessAdapterRun({
      processResult,
      events: collector.events,
      eventsTruncated: collector.truncated,
      droppedEvents: collector.dropped,
      toolCallCount,
      final,
      usage,
      explicitError,
      fallbackText: outputParts.join(''),
      redactSecrets: task.mcpEndpoint ? [task.mcpEndpoint.token] : [],
    });
  };

  const probe = async (deps: HarnessProbeDeps = {}): Promise<HarnessProbeResult> => {
    const probeResult = await probeHarnessExecutable(
      {
        command,
        versionArgs: ['--version'],
        authArgs: ['auth', 'status', '--json'],
        interpretAuth: interpretClaudeAuth,
      },
      {
        ...deps,
        ...(config.env !== undefined ? { env: config.env } : {}),
        ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
        ...(config.probeTimeoutMs !== undefined && deps.timeoutMs === undefined
          ? { timeoutMs: config.probeTimeoutMs }
          : {}),
      },
    );
    const capabilities = claudeCapabilities(config);
    if (
      probeResult.version === undefined ||
      !supportsMinimumVersion(probeResult.version, CLAUDE_MINIMUM_MCP_VERSION)
    ) {
      capabilities.coreMcpTools = false;
    }
    return { ...probeResult, capabilities };
  };

  return {
    type: 'claude-code',
    capabilities: () => claudeCapabilities(config),
    probe,
    buildInvocation,
    run,
  };
}

export const CLAUDE_CODE_DEFAULT_COMMAND = 'claude';
