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

export type CodexAdapterConfig = HarnessAdapterConfigBase;
export const CODEX_DEFAULT_COMMAND = 'codex';
export const CODEX_MCP_TOKEN_ENV = 'OPHINION_MCP_TOKEN';
const CODEX_MINIMUM_MCP_VERSION = '0.40.0';
const CODEX_MINIMUM_SCHEMA_VERSION = '0.30.0';

function codexCapabilities(config: CodexAdapterConfig): ProviderCapabilities {
  return {
    structuredOutput: true,
    streaming: false,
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
    costReporting: false,
    modelDiscovery: false,
  };
}

function configKeyPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

function formatTomlArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(',')}]`;
}

function preapprovedConfigArgs(task: HarnessRunTask): string[] {
  const mcpToolsByServer = new Map<string, Set<string>>();
  const plainTools = new Set<string>();
  const internalServer = configKeyPart(task.mcpEndpoint?.serverName ?? 'ophinion');
  for (const ref of task.preapproved) {
    if (ref.kind === 'mcp') {
      const server = configKeyPart(ref.server);
      const tools = mcpToolsByServer.get(server) ?? new Set<string>();
      tools.add(ref.tool);
      mcpToolsByServer.set(server, tools);
    } else {
      plainTools.add(ref.name);
      if (task.mcpEndpoint) {
        const tools = mcpToolsByServer.get(internalServer) ?? new Set<string>();
        tools.add(ref.name);
        mcpToolsByServer.set(internalServer, tools);
      }
    }
  }
  const args: string[] = [];
  if (plainTools.size > 0) {
    args.push('-c', `tools.allowed=${formatTomlArray([...plainTools])}`);
  }
  for (const [server, tools] of mcpToolsByServer) {
    args.push('-c', `mcp_servers.${server}.enabled_tools=${formatTomlArray([...tools])}`);
  }
  return args;
}

function interpretCodexAuth(result: HarnessRunResult): 'authenticated' | 'unauthenticated' | null {
  if (result.spawnErrorCode !== undefined) return null;
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (result.exitCode === 0) {
    if (text.includes('not logged in') || text.includes('not authenticated'))
      return 'unauthenticated';
    return 'authenticated';
  }
  if (text.includes('not logged in') || text.includes('login') || text.includes('401')) {
    return 'unauthenticated';
  }
  return 'unauthenticated';
}

export function createCodexAdapter(config: CodexAdapterConfig = {}): HarnessAdapter {
  const command = resolveHarnessCommand(config, CODEX_DEFAULT_COMMAND);
  const model = resolveHarnessModel(config);

  // eslint-disable-next-line sonarjs/cognitive-complexity -- tier and grant flag mapping
  const buildInvocation = (task: HarnessRunTask): HarnessInvocation => {
    if (task.tier === 'host' && !config.hostConsent) {
      throw new HarnessInvocationError(
        'unauthorized',
        'Codex host permission tier requires explicit consent',
      );
    }
    const args: string[] = ['exec', '--json', '--color', 'never'];
    const taskModel = task.model ?? model;
    const timeoutMs = task.timeoutMs ?? config.timeoutMs;
    if (taskModel !== undefined) args.push('--model', taskModel);

    if (task.tier === 'no_tools') {
      args.push(
        '--sandbox',
        'read-only',
        '--ask-for-approval',
        'never',
        '-c',
        'tools.enabled=false',
      );
    } else if (task.tier === 'workspace') {
      args.push('--sandbox', 'workspace-write', '--ask-for-approval', 'on-request');
    } else {
      args.push('--sandbox', 'danger-full-access', '--ask-for-approval', 'never');
    }

    if (task.tier !== 'no_tools') {
      args.push(
        '-c',
        `sandbox_workspace_write.network_access=${task.network ? 'true' : 'false'}`,
        '-c',
        `tools.web_search=${task.network ? 'true' : 'false'}`,
      );
      args.push(...preapprovedConfigArgs(task));
    }

    const envOverrides: Record<string, string> = { ...(task.envOverrides ?? {}) };
    const files: { path: string; content: string; mode?: number }[] = [];
    if (task.mcpEndpoint && task.tier !== 'no_tools') {
      const server = configKeyPart(task.mcpEndpoint.serverName ?? 'ophinion');
      args.push(
        '-c',
        `mcp_servers.${server}.enabled=true`,
        '-c',
        `mcp_servers.${server}.url=${task.mcpEndpoint.url}`,
        '-c',
        `mcp_servers.${server}.bearer_token_env_var=${CODEX_MCP_TOKEN_ENV}`,
      );
      envOverrides[CODEX_MCP_TOKEN_ENV] = task.mcpEndpoint.token;
    }

    if (task.responseSchema !== undefined && task.tier !== 'no_tools') {
      const schemaPath = join(task.cwd, '.ophinion-schema.json');
      files.push({
        path: schemaPath,
        content: `${JSON.stringify(task.responseSchema, null, 2)}\n`,
        mode: 0o600,
      });
      args.push('--output-schema', schemaPath);
    }
    if (config.extraArgs) args.push(...config.extraArgs);

    return {
      command,
      args,
      cwd: task.cwd,
      stdin: task.prompt,
      closeStdin: true,
      files,
      envOverrides,
      ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(config.killGraceMs !== undefined ? { killGraceMs: config.killGraceMs } : {}),
    };
  };

  /* eslint-disable sonarjs/cognitive-complexity -- codex request lifecycle */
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
    const nextPermissionId = createRequestIdFactory('codex-permission');
    const starts = new Map<
      string,
      { name: string; identity: ParsedHarnessTool; startedAt: number }
    >();
    const countedCalls = new Set<string>();
    const outputParts: string[] = [];
    let toolCallCount = 0;
    let final: { text: string; structured?: JsonValue } | null = null;
    let finalEmitted = false;
    let usage: TaskUsage = emptyTaskUsage();
    let explicitError: LlmErrorEnvelope | null = null;
    let generatedCallId = 0;

    const pushToolStart = (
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

    const handlePermission = async (
      wireName: string,
      input: unknown,
      requestId: string | undefined,
      server: string | undefined,
      tool: string | undefined,
      control: HarnessStreamControl,
    ): Promise<void> => {
      let effectiveWireName = wireName;
      if (effectiveWireName.length === 0) {
        effectiveWireName = server && tool ? `mcp__${server}__${tool}` : 'unknown_tool';
      }
      const outcome = await handleHarnessPermission(
        {
          ...(requestId !== undefined ? { requestId } : {}),
          wireName: effectiveWireName,
          ...(server !== undefined && tool !== undefined ? { server, tool } : {}),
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
      control.writeLine(
        JSON.stringify({
          type: 'approval_response',
          request_id: outcome.requestId,
          decision: outcome.decision,
          ...(outcome.decision === 'deny'
            ? { message: outcome.message ?? 'Permission denied by policy' }
            : {}),
        }),
      );
    };

    const handleItem = (
      event: JsonObject,
      phase: 'started' | 'completed',
      control: HarnessStreamControl,
    ): void | Promise<void> => {
      const item = isRecord(event.item) ? event.item : event;
      const itemType = firstString(item, 'type') ?? '';
      generatedCallId += 1;
      const fallbackId = `codex-item-${generatedCallId}`;
      const callId = firstString(item, 'id') ?? firstString(event, 'item_id') ?? fallbackId;

      if (itemType === 'agent_message') {
        const text = typeof item.text === 'string' ? item.text : '';
        if (phase === 'completed' && text.length > 0) {
          const delta = boundOutputDelta(text);
          outputParts.push(delta.delta);
          collector.push({
            type: 'output',
            delta: delta.delta,
            ...(delta.truncated ? { truncated: true } : {}),
          });
          final = { text: outputParts.join('') };
        }
        return;
      }

      if (
        itemType === 'approval_request' ||
        itemType === 'permission_request' ||
        itemType === 'tool_approval_request'
      ) {
        if (phase !== 'started') return;
        const server = firstString(item, 'server');
        const tool = firstString(item, 'tool');
        let wireName = firstString(item, 'tool_name', 'name') ?? '';
        if (wireName.length === 0 && server && tool) wireName = `mcp__${server}__${tool}`;
        return handlePermission(
          wireName,
          item.input ?? item.arguments,
          firstString(item, 'id'),
          server,
          tool,
          control,
        );
      }

      const isToolItem =
        itemType === 'command_execution' ||
        itemType === 'mcp_tool_call' ||
        itemType === 'file_change' ||
        itemType === 'web_search' ||
        itemType === 'tool_call';
      if (!isToolItem) return;

      const existing = starts.get(callId);
      let server: string | undefined;
      let tool: string | undefined;
      let wireName: string;
      const itemName = firstString(item, 'name');
      if (itemType === 'mcp_tool_call') {
        server = firstString(item, 'server') ?? 'unknown';
        tool =
          firstString(item, 'tool') ??
          (itemName ? itemName.slice(itemName.lastIndexOf('__') + 2) : 'unknown_tool');
        wireName = itemName && itemName.length > 0 ? itemName : `mcp__${server}__${tool}`;
      } else if (itemType === 'command_execution') {
        wireName = itemName ?? 'shell';
      } else if (itemType === 'file_change') {
        wireName = itemName ?? 'apply_patch';
      } else if (itemType === 'web_search') {
        wireName = itemName ?? 'web_search';
      } else {
        wireName = itemName ?? 'unknown_tool';
        const explicitServer = firstString(item, 'server');
        const explicitTool = firstString(item, 'tool');
        if (explicitServer && explicitTool) {
          server = explicitServer;
          tool = explicitTool;
        }
      }
      const identity =
        existing?.identity ??
        (server !== undefined && tool !== undefined
          ? parseHarnessToolIdentity(wireName, { server, tool })
          : parseHarnessToolIdentity(wireName));
      const effectiveName = existing?.name ?? wireName;

      if (phase === 'started') {
        pushToolStart(callId, effectiveName, identity, control.clock());
        return;
      }
      if (!existing) pushToolStart(callId, effectiveName, identity, control.clock());
      const statusText = firstString(item, 'status') ?? '';
      const exitCode = firstNumber(item, 'exit_code');
      const failed =
        (item.error !== undefined && item.error !== null) ||
        (exitCode !== undefined && exitCode !== 0) ||
        statusText === 'failed' ||
        statusText === 'error';
      let status: 'succeeded' | 'failed' | 'denied' | 'cancelled' = 'succeeded';
      if (statusText === 'declined') status = 'denied';
      else if (statusText === 'cancelled') status = 'cancelled';
      else if (failed) status = 'failed';
      const rawDuration = firstNumber(item, 'duration_ms');
      const durationMs =
        rawDuration !== undefined
          ? Math.max(0, rawDuration)
          : Math.max(0, control.clock() - (existing?.startedAt ?? control.clock()));
      collector.push({
        type: 'tool_call_finished',
        callId,
        name: effectiveName,
        source: identity.source,
        category: identity.category,
        durationMs,
        status,
      });
    };

    const onEvent = (event: JsonObject, control: HarnessStreamControl): void | Promise<void> => {
      const type = firstString(event, 'type') ?? '';
      if (type === 'item.started') return handleItem(event, 'started', control);
      if (type === 'item.completed') return handleItem(event, 'completed', control);
      if (type === 'permission_request' || type === 'approval_request') {
        const server = firstString(event, 'server');
        const tool = firstString(event, 'tool');
        let wireName = firstString(event, 'tool_name', 'name') ?? '';
        if (wireName.length === 0 && server && tool) wireName = `mcp__${server}__${tool}`;
        if (wireName.length === 0 && server === undefined && typeof event.tool === 'string') {
          wireName = event.tool;
        }
        return handlePermission(
          wireName,
          event.input ?? event.arguments,
          firstString(event, 'request_id', 'id'),
          server,
          tool,
          control,
        );
      }
      if (type === 'turn.completed') {
        const rawUsage = isRecord(event.usage) ? event.usage : undefined;
        if (rawUsage) {
          usage = updateTaskUsage(usage, {
            inputTokens: firstNumber(rawUsage, 'input_tokens'),
            outputTokens: firstNumber(rawUsage, 'output_tokens'),
            totalTokens: firstNumber(rawUsage, 'total_tokens'),
          });
          collector.push({ type: 'usage', usage });
        }
        const text = outputParts.join('');
        final = final ?? { text };
        if (!finalEmitted) {
          finalEmitted = true;
          collector.push({ type: 'final', text: final.text });
        }
        control.closeStdin();
        return;
      }
      if (type === 'turn.failed' || type === 'error') {
        const errorRecord = isRecord(event.error) ? event.error : event;
        const message = firstString(errorRecord, 'message', 'error') ?? 'Codex reported an error';
        explicitError = mapHarnessErrorText(message, 'Codex reported an error');
        collector.push({ type: 'error', error: explicitError });
        return;
      }
      if (type === 'usage') {
        usage = updateTaskUsage(usage, {
          inputTokens: firstNumber(event, 'inputTokens', 'input_tokens'),
          outputTokens: firstNumber(event, 'outputTokens', 'output_tokens'),
          totalTokens: firstNumber(event, 'totalTokens', 'total_tokens'),
          costUsd: firstNumber(event, 'costUsd', 'cost_usd'),
        });
        collector.push({ type: 'usage', usage });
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
    const currentFinal = final as { text: string; structured?: JsonValue } | null;
    let structured: JsonValue | undefined;
    const finalText = currentFinal?.text ?? outputParts.join('');
    if (
      processResult.error === null &&
      explicitError === null &&
      task.responseSchema !== undefined &&
      finalText.trim().length > 0
    ) {
      try {
        structured = JSON.parse(finalText) as JsonValue;
      } catch {
        structured = undefined;
      }
    }
    const resolvedFinal =
      currentFinal === null && finalText.length > 0 ? { text: finalText } : currentFinal;
    return finalizeHarnessAdapterRun({
      processResult,
      events: collector.events,
      eventsTruncated: collector.truncated,
      droppedEvents: collector.dropped,
      toolCallCount,
      final:
        resolvedFinal !== null
          ? { ...resolvedFinal, ...(structured !== undefined ? { structured } : {}) }
          : null,
      usage,
      explicitError,
      fallbackText: outputParts.join(''),
      redactSecrets: task.mcpEndpoint ? [task.mcpEndpoint.token] : [],
    });
  };

  /* eslint-enable sonarjs/cognitive-complexity */
  const probe = async (deps: HarnessProbeDeps = {}): Promise<HarnessProbeResult> => {
    const probeResult = await probeHarnessExecutable(
      {
        command,
        versionArgs: ['--version'],
        authArgs: ['login', 'status'],
        interpretAuth: interpretCodexAuth,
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
    const capabilities = codexCapabilities(config);
    if (
      probeResult.version === undefined ||
      !supportsMinimumVersion(probeResult.version, CODEX_MINIMUM_MCP_VERSION)
    ) {
      capabilities.coreMcpTools = false;
    }
    if (
      probeResult.version === undefined ||
      !supportsMinimumVersion(probeResult.version, CODEX_MINIMUM_SCHEMA_VERSION)
    ) {
      capabilities.structuredOutput = false;
    }
    return { ...probeResult, capabilities };
  };

  return {
    type: 'codex',
    capabilities: () => codexCapabilities(config),
    probe,
    buildInvocation,
    run,
  };
}
