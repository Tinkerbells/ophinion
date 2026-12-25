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

export type PiMode = 'rpc' | 'headless';
export interface PiAdapterConfig extends HarnessAdapterConfigBase {
  mode?: PiMode;
}

export const PI_DEFAULT_COMMAND = 'pi';
const PI_MINIMUM_MCP_VERSION = '0.1.0';

function resolvePiMode(config: PiAdapterConfig): PiMode {
  if (config.mode === 'rpc') return 'rpc';
  if (config.mode === 'headless') return 'headless';
  const setting = config.settings?.mode;
  if (setting === 'rpc') return 'rpc';
  if (setting === 'headless') return 'headless';
  return 'headless';
}

function piCapabilities(config: PiAdapterConfig): ProviderCapabilities {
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

function piPreapprovedTools(task: HarnessRunTask): string[] {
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

function piMcpConfig(endpoint: { url: string; token: string; serverName?: string }): string {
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

function interpretPiAuth(result: HarnessRunResult): 'authenticated' | 'unauthenticated' | null {
  if (result.spawnErrorCode !== undefined) return null;
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (result.exitCode === 0) {
    if (text.includes('not authenticated') || text.includes('not logged in')) {
      return 'unauthenticated';
    }
    if (text.includes('"authenticated":false') || text.includes('"loggedin":false')) {
      return 'unauthenticated';
    }
    return 'authenticated';
  }
  return 'unauthenticated';
}

export function createPiAdapter(config: PiAdapterConfig = {}): HarnessAdapter {
  const command = resolveHarnessCommand(config, PI_DEFAULT_COMMAND);
  const model = resolveHarnessModel(config);
  const configuredMode = resolvePiMode(config);

  // eslint-disable-next-line sonarjs/cognitive-complexity -- tier and grant flag mapping
  const buildInvocation = (task: HarnessRunTask): HarnessInvocation => {
    if (task.tier === 'host' && !config.hostConsent) {
      throw new HarnessInvocationError(
        'unauthorized',
        'Pi host permission tier requires explicit consent',
      );
    }
    const args: string[] =
      configuredMode === 'rpc'
        ? ['--rpc', '--input-format', 'jsonl']
        : ['--headless', '--output-format', 'jsonl'];
    const taskModel = task.model ?? model;
    const timeoutMs = task.timeoutMs ?? config.timeoutMs;
    if (taskModel !== undefined) args.push('--model', taskModel);

    if (task.tier === 'no_tools') {
      args.push('--no-tools');
    } else {
      args.push('--permission-mode', task.tier === 'workspace' ? 'workspace' : 'host');
      args.push(task.network ? '--network' : '--no-network');
      for (const tool of piPreapprovedTools(task)) args.push('--allowed-tool', tool);
    }

    const files: { path: string; content: string; mode?: number }[] = [];
    if (task.mcpEndpoint && task.tier !== 'no_tools') {
      const configPath = join(task.cwd, '.ophinion-pi-mcp.json');
      files.push({
        path: configPath,
        content: piMcpConfig(task.mcpEndpoint),
        mode: 0o600,
      });
      args.push('--mcp-config', configPath);
    }
    if (config.extraArgs) args.push(...config.extraArgs);

    const stdin =
      configuredMode === 'rpc'
        ? `${JSON.stringify({ type: 'prompt', content: task.prompt })}\n`
        : task.prompt;
    return {
      command,
      args,
      cwd: task.cwd,
      stdin,
      closeStdin: configuredMode !== 'rpc',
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
    const interactive = !invocation.closeStdin;
    const collector = new CanonicalEventCollector(deps.maxCanonicalEvents, deps.onCanonicalEvent);
    const nextPermissionId = createRequestIdFactory('pi-permission');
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

    const pushStart = (
      callId: string,
      name: string,
      identity: ParsedHarnessTool,
      clock: number,
    ): void => {
      starts.set(callId, { name, identity, startedAt: clock });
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
    };

    const secrets = task.mcpEndpoint ? [task.mcpEndpoint.token] : [];
    const pushTextDelta = (text: string): void => {
      if (text.length === 0) return;
      const delta = boundOutputDelta(text);
      outputParts.push(delta.delta);
      collector.push({
        type: 'output',
        delta: delta.delta,
        ...(delta.truncated ? { truncated: true } : {}),
      });
    };
    const pushReasoningDelta = (text: string): void => {
      if (text.length === 0) return;
      const delta = boundOutputDelta(text);
      collector.push({
        type: 'reasoning',
        delta: delta.delta,
        ...(delta.truncated ? { truncated: true } : {}),
      });
    };
    // eslint-disable-next-line sonarjs/cognitive-complexity -- pi event dispatch
    const onEvent = (event: JsonObject, control: HarnessStreamControl): void | Promise<void> => {
      const type = firstString(event, 'type') ?? '';
      if (
        type === 'output' ||
        type === 'text_delta' ||
        type === 'assistant_delta' ||
        type === 'text'
      ) {
        pushTextDelta(firstString(event, 'text', 'delta') ?? '');
        return;
      }
      if (
        type === 'thinking_delta' ||
        type === 'thought_delta' ||
        type === 'reasoning_delta' ||
        type === 'thinking' ||
        type === 'thought' ||
        type === 'reasoning'
      ) {
        pushReasoningDelta(
          firstString(event, 'text', 'delta', 'thinking', 'thought', 'reasoning') ?? '',
        );
        return;
      }
      if (type === 'message_update') {
        const stream = isRecord(event.assistantMessageEvent)
          ? event.assistantMessageEvent
          : undefined;
        const streamType = stream ? (firstString(stream, 'type') ?? '') : '';
        if (streamType === 'text_delta') {
          pushTextDelta(firstString(stream ?? {}, 'delta', 'text') ?? '');
        } else if (streamType === 'thinking_delta' || streamType === 'thought_delta') {
          pushReasoningDelta(
            firstString(stream ?? {}, 'delta', 'thinking', 'thought', 'text') ?? '',
          );
        }
        return;
      }
      if (type === 'tool_start' || type === 'tool_call_started' || type === 'tool_call') {
        generatedCallId += 1;
        const callId = firstString(event, 'id', 'call_id') ?? `pi-tool-${generatedCallId}`;
        const server = firstString(event, 'server');
        const tool = firstString(event, 'tool');
        let name = firstString(event, 'name', 'tool_name') ?? '';
        if (name.length === 0) name = server && tool ? `mcp__${server}__${tool}` : 'unknown_tool';
        const identity =
          server !== undefined && tool !== undefined
            ? parseHarnessToolIdentity(name, { server, tool })
            : parseHarnessToolIdentity(name);
        pushStart(callId, name, identity, control.clock());
        return;
      }
      if (type === 'tool_end' || type === 'tool_call_finished' || type === 'tool_result') {
        const callId = firstString(event, 'id', 'call_id') ?? '';
        const existing = callId.length > 0 ? starts.get(callId) : undefined;
        const name = firstString(event, 'name', 'tool_name') ?? existing?.name ?? 'unknown_tool';
        const identity = existing?.identity ?? parseHarnessToolIdentity(name);
        const effectiveCallId = callId.length > 0 ? callId : `pi-tool-${starts.size + 1}`;
        if (!existing) pushStart(effectiveCallId, name, identity, control.clock());
        const statusText = firstString(event, 'status') ?? '';
        const failed =
          event.is_error === true || event.error !== undefined || statusText === 'failed';
        let status: 'succeeded' | 'failed' | 'denied' | 'cancelled' = 'succeeded';
        if (statusText === 'denied') status = 'denied';
        else if (statusText === 'cancelled') status = 'cancelled';
        else if (failed) status = 'failed';
        const rawDuration = firstNumber(event, 'durationMs', 'duration_ms');
        const durationMs =
          rawDuration !== undefined && Number.isFinite(rawDuration)
            ? Math.max(0, rawDuration)
            : Math.max(0, control.clock() - (existing?.startedAt ?? control.clock()));
        collector.push({
          type: 'tool_call_finished',
          callId: effectiveCallId,
          name,
          source: identity.source,
          category: identity.category,
          durationMs,
          status,
        });
        return;
      }
      if (type === 'permission_request' || type === 'permission_requested') {
        const server = firstString(event, 'server');
        const eventTool = firstString(event, 'tool');
        const explicitTool = server && eventTool ? eventTool : undefined;
        let wireName = firstString(event, 'tool_name', 'name') ?? '';
        if (wireName.length === 0) wireName = eventTool ?? '';
        if (wireName.length === 0 && server && explicitTool) {
          wireName = `mcp__${server}__${explicitTool}`;
        }
        if (wireName.length === 0) return;
        const requestId = firstString(event, 'request_id', 'id');
        return handleHarnessPermission(
          {
            ...(requestId !== undefined ? { requestId } : {}),
            wireName,
            ...(server !== undefined && explicitTool !== undefined
              ? { server, tool: explicitTool }
              : {}),
            arguments: event.arguments ?? event.input,
          },
          {
            ...(deps.permissionHandler !== undefined ? { handler: deps.permissionHandler } : {}),
            collector,
            ...(deps.reporter !== undefined ? { reporter: deps.reporter } : {}),
            secrets,
            nextRequestId: nextPermissionId,
          },
        ).then((outcome) => {
          if (!interactive) return;
          control.writeLine(
            JSON.stringify({
              type: 'permission_response',
              request_id: outcome.requestId,
              decision: outcome.decision,
              ...(outcome.decision === 'deny'
                ? { message: outcome.message ?? 'Permission denied by policy' }
                : {}),
            }),
          );
        });
      }
      if (type === 'usage' || type === 'usage_update') {
        const source = isRecord(event.usage) ? event.usage : event;
        usage = updateTaskUsage(usage, {
          inputTokens: firstNumber(source, 'inputTokens', 'input_tokens'),
          outputTokens: firstNumber(source, 'outputTokens', 'output_tokens'),
          totalTokens: firstNumber(source, 'totalTokens', 'total_tokens'),
          costUsd: firstNumber(source, 'costUsd', 'cost_usd'),
        });
        collector.push({ type: 'usage', usage });
        return;
      }
      if (type === 'result' || type === 'final' || type === 'done' || type === 'message_end') {
        const message = isRecord(event.message) ? event.message : undefined;
        let text = firstString(event, 'text', 'result') ?? '';
        if (text.length === 0 && message) text = firstString(message, 'text') ?? '';
        if (text.length === 0) text = outputParts.join('');
        const structured = event.structured ?? event.structured_output;
        final = {
          text,
          ...(structured !== undefined ? { structured: structured as JsonValue } : {}),
        };
        collector.push({
          type: 'final',
          text,
          ...(structured !== undefined ? { structured: structured as JsonValue } : {}),
        });
        control.closeStdin();
        return;
      }
      if (type === 'error') {
        const message = firstString(event, 'message', 'error') ?? 'Pi reported an error';
        explicitError = mapHarnessErrorText(message, 'Pi reported an error');
        collector.push({ type: 'error', error: explicitError });
      }
    };

    const runDeps: HarnessRunDeps = {
      ...deps,
      ...(deps.env === undefined && config.env !== undefined ? { env: config.env } : {}),
      ...(deps.envAllowlist === undefined && config.envAllowlist !== undefined
        ? { envAllowlist: config.envAllowlist }
        : {}),
    };
    const { processResult } = await runHarnessStream(invocation, runDeps, { onEvent });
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
      redactSecrets: secrets,
    });
  };

  const probe = async (deps: HarnessProbeDeps = {}): Promise<HarnessProbeResult> => {
    const probeResult = await probeHarnessExecutable(
      {
        command,
        versionArgs: ['--version'],
        authArgs: ['auth', 'status'],
        interpretAuth: interpretPiAuth,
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
    const capabilities = piCapabilities(config);
    if (
      probeResult.version === undefined ||
      !supportsMinimumVersion(probeResult.version, PI_MINIMUM_MCP_VERSION)
    ) {
      capabilities.coreMcpTools = false;
    }
    return { ...probeResult, capabilities };
  };

  return {
    type: 'pi',
    capabilities: () => piCapabilities(config),
    probe,
    buildInvocation,
    run,
  };
}
