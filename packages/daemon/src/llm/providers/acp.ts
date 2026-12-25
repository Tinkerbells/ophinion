import {
  type JsonObject,
  type JsonValue,
  type LlmErrorEnvelope,
  type ProviderCapabilities,
  type TaskUsage,
  type ToolCategory,
} from '@ophinion/protocol/llm/descriptor';
import { createLlmErrorEnvelope } from '@ophinion/protocol/llm/errors';
import {
  CanonicalEventCollector,
  HarnessInvocationError,
  HarnessProcess,
  boundOutputDelta,
  createDeferred,
  createRequestIdFactory,
  emptyTaskUsage,
  failedAdapterRunResult,
  finalizeHarnessAdapterRun,
  firstNumber,
  firstString,
  handleHarnessPermission,
  isRecord,
  mapHarnessFailureText,
  parseHarnessToolIdentity,
  probeHarnessExecutable,
  resolveHarnessCommand,
  supportsMinimumVersion,
  updateTaskUsage,
  type HarnessAdapter,
  type HarnessAdapterConfigBase,
  type HarnessAdapterRunResult,
  type HarnessInvocation,
  type HarnessProbeDeps,
  type HarnessProbeResult,
  type HarnessRunDeps,
  type HarnessRunTask,
  type ParsedHarnessTool,
} from './harness-process.js';

export type AcpAdapterConfig = HarnessAdapterConfigBase;
export const ACP_DEFAULT_COMMAND = 'acp';
export const ACP_REQUEST_TIMEOUT_MS = 60_000;
const ACP_MINIMUM_MCP_VERSION = '0.1.0';

const ACP_KIND_CATEGORY: Record<string, ToolCategory> = {
  execute: 'shell',
  read: 'files',
  edit: 'files',
  delete: 'files',
  move: 'files',
  search: 'files',
  fetch: 'web',
  think: 'other',
  switch_mode: 'other',
  other: 'other',
  mcp: 'mcp',
};

class AcpProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpProtocolError';
  }
}

class AcpRpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpRpcError';
  }
}

class AcpTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcpTransportError';
  }
}

class AcpTimeoutError extends Error {
  constructor() {
    super('ACP request timed out');
    this.name = 'AcpTimeoutError';
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

function acpCapabilities(config: AcpAdapterConfig): ProviderCapabilities {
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

function acpSupportsMcp(
  agentCapabilities: Record<string, unknown>,
  initResult: Record<string, unknown>,
): boolean {
  let mcp = initResult.mcpCapabilities;
  if (agentCapabilities.mcpCapabilities !== undefined) {
    mcp = agentCapabilities.mcpCapabilities;
  }
  if (isRecord(mcp)) {
    if (mcp.http === true || mcp.sse === true || mcp.stdio === true) return true;
    for (const key of Object.keys(mcp)) {
      if (key !== 'http' && key !== 'sse' && key !== 'stdio') return true;
    }
    return false;
  }
  if (typeof agentCapabilities.mcpServers === 'boolean') return agentCapabilities.mcpServers;
  if (Array.isArray(agentCapabilities.mcpServers)) return true;
  if (typeof initResult.mcpServers === 'boolean') return initResult.mcpServers;
  return false;
}

function selectPermissionOption(
  options: readonly unknown[],
  decision: 'allow' | 'deny',
): string | null {
  const prefix = decision === 'allow' ? 'allow' : 'reject';
  let fallback: string | null = null;
  for (const option of options) {
    if (!isRecord(option)) continue;
    const optionId = firstString(option, 'optionId');
    const kind = firstString(option, 'kind');
    if (optionId === undefined || kind === undefined) continue;
    if (!kind.startsWith(prefix)) continue;
    if (kind === `${prefix}_once`) return optionId;
    fallback ??= optionId;
  }
  return fallback;
}

function readAcpUsage(record: Record<string, unknown>): {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
} {
  const input = firstNumber(record, 'inputTokens', 'input_tokens');
  const output = firstNumber(record, 'outputTokens', 'output_tokens');
  const total = firstNumber(record, 'totalTokens', 'total_tokens');
  const cost = firstNumber(record, 'costUsd', 'cost_usd');
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

export function createAcpAdapter(config: AcpAdapterConfig = {}): HarnessAdapter {
  const command = resolveHarnessCommand(config, ACP_DEFAULT_COMMAND);

  const buildInvocation = (task: HarnessRunTask): HarnessInvocation => {
    if (task.tier === 'host' && !config.hostConsent) {
      throw new HarnessInvocationError(
        'unauthorized',
        'ACP host permission tier requires explicit consent',
      );
    }
    const timeoutMs = task.timeoutMs ?? config.timeoutMs;
    return {
      command,
      args: [...(config.extraArgs ?? [])],
      cwd: task.cwd,
      stdin: null,
      closeStdin: false,
      ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
      ...(task.envOverrides !== undefined ? { envOverrides: task.envOverrides } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(config.killGraceMs !== undefined ? { killGraceMs: config.killGraceMs } : {}),
    };
  };

  /* eslint-disable sonarjs/cognitive-complexity -- ACP request lifecycle */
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
    const nextPermissionId = createRequestIdFactory('acp-permission');
    const starts = new Map<
      string,
      { name: string; identity: ParsedHarnessTool; startedAt: number }
    >();
    const countedCalls = new Set<string>();
    const pendingRpc = new Map<number, PendingRpc>();
    const pendingPermissions: Promise<void>[] = [];
    const outputParts: string[] = [];
    const secrets = task.mcpEndpoint ? [task.mcpEndpoint.token] : [];
    const now = deps.now ?? Date.now;
    let harness: HarnessProcess | null = null;
    let sessionId: string | null = null;
    let protocolFailed = false;
    let nextRpcId = 0;
    let toolCallCount = 0;
    let final: { text: string; structured?: JsonValue } | null = null;
    let finalEmitted = false;
    let usage: TaskUsage = emptyTaskUsage();
    let explicitError: LlmErrorEnvelope | null = null;
    let generatedToolId = 0;

    const sendJson = (message: unknown): boolean => {
      if (!harness || !harness.running) return false;
      return harness.writeLine(JSON.stringify(message));
    };

    const rejectPending = (error: Error): void => {
      for (const [id, entry] of [...pendingRpc]) {
        clearTimeout(entry.timer);
        pendingRpc.delete(id);
        entry.reject(error);
      }
    };

    const protocolFail = (message: string): void => {
      if (protocolFailed) return;
      protocolFailed = true;
      explicitError ??= createLlmErrorEnvelope({
        code: 'provider_protocol_error',
        message: 'ACP agent returned a malformed protocol response',
      });
      rejectPending(new AcpProtocolError(message));
      harness?.failProtocol(message);
    };

    const applyUsage = (record: Record<string, unknown>): void => {
      const patch = readAcpUsage(record);
      if (
        patch.inputTokens === undefined &&
        patch.outputTokens === undefined &&
        patch.totalTokens === undefined &&
        patch.costUsd === undefined
      ) {
        return;
      }
      usage = updateTaskUsage(usage, patch);
      collector.push({ type: 'usage', usage });
    };

    const pushStart = (
      callId: string,
      name: string,
      identity: ParsedHarnessTool,
      category: ToolCategory,
    ): void => {
      starts.set(callId, { name, identity, startedAt: now() });
      if (!countedCalls.has(callId)) {
        countedCalls.add(callId);
        toolCallCount += 1;
      }
      collector.push({
        type: 'tool_call_started',
        callId,
        name,
        source: identity.source,
        category,
      });
    };

    const handleSessionUpdate = (params: unknown): void => {
      if (!isRecord(params)) {
        protocolFail('ACP session/update params were not an object');
        return;
      }
      if (
        sessionId !== null &&
        typeof params.sessionId === 'string' &&
        params.sessionId !== sessionId
      ) {
        return;
      }
      const update = firstString(params, 'sessionUpdate') ?? '';
      if (update === 'agent_message_chunk') {
        const content = isRecord(params.content) ? params.content : undefined;
        if (content && content.type === 'text' && typeof content.text === 'string') {
          const delta = boundOutputDelta(content.text);
          outputParts.push(delta.delta);
          collector.push({
            type: 'output',
            delta: delta.delta,
            ...(delta.truncated ? { truncated: true } : {}),
          });
        }
        return;
      }
      if (update === 'agent_thought_chunk') {
        const content = isRecord(params.content) ? params.content : undefined;
        if (content && content.type === 'text' && typeof content.text === 'string') {
          const delta = boundOutputDelta(content.text);
          collector.push({
            type: 'reasoning',
            delta: delta.delta,
            ...(delta.truncated ? { truncated: true } : {}),
          });
        }
        return;
      }
      if (update === 'tool_call') {
        generatedToolId += 1;
        const callId = firstString(params, 'toolCallId', 'tool_call_id') ?? '';
        if (callId.length === 0) {
          protocolFail('ACP tool_call update was missing a tool call id');
          return;
        }
        if (starts.has(callId)) return;
        const server = firstString(params, 'server');
        const explicitTool = firstString(params, 'tool');
        let name = firstString(params, 'title', 'name', 'toolName') ?? '';
        if (name.length === 0) {
          name =
            server && explicitTool
              ? `mcp__${server}__${explicitTool}`
              : `acp-tool-${generatedToolId}`;
        }
        const identity =
          server !== undefined && explicitTool !== undefined
            ? parseHarnessToolIdentity(name, { server, tool: explicitTool })
            : parseHarnessToolIdentity(name);
        const kind = firstString(params, 'kind') ?? '';
        const category =
          identity.source.kind === 'mcp' ? 'mcp' : (ACP_KIND_CATEGORY[kind] ?? identity.category);
        pushStart(callId, name, identity, category);
        return;
      }
      if (update === 'tool_call_update') {
        const callId = firstString(params, 'toolCallId', 'tool_call_id') ?? '';
        if (callId.length === 0) {
          protocolFail('ACP tool_call_update was missing a tool call id');
          return;
        }
        const status = firstString(params, 'status') ?? '';
        if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return;
        const existing = starts.get(callId);
        let name = existing?.name ?? 'unknown_tool';
        let identity = existing?.identity ?? parseHarnessToolIdentity(name);
        let category = identity.category;
        if (!existing) {
          const server = firstString(params, 'server');
          const explicitTool = firstString(params, 'tool');
          name =
            firstString(params, 'title', 'name') ??
            (server && explicitTool ? `mcp__${server}__${explicitTool}` : 'unknown_tool');
          identity =
            server !== undefined && explicitTool !== undefined
              ? parseHarnessToolIdentity(name, { server, tool: explicitTool })
              : parseHarnessToolIdentity(name);
          const kind = firstString(params, 'kind') ?? '';
          category =
            identity.source.kind === 'mcp' ? 'mcp' : (ACP_KIND_CATEGORY[kind] ?? identity.category);
          pushStart(callId, name, identity, category);
        }
        let finishedStatus: 'succeeded' | 'failed' | 'cancelled' = 'succeeded';
        if (status === 'cancelled') finishedStatus = 'cancelled';
        else if (status === 'failed') finishedStatus = 'failed';
        collector.push({
          type: 'tool_call_finished',
          callId,
          name,
          source: identity.source,
          category,
          durationMs: Math.max(0, now() - (existing?.startedAt ?? now())),
          status: finishedStatus,
        });
        return;
      }
      if (update === 'usage_update') {
        if (isRecord(params.usage)) applyUsage(params.usage);
        else applyUsage(params);
      }
    };

    const handlePermissionRequest = async (
      rpcId: string | number,
      paramsInput: unknown,
    ): Promise<void> => {
      const params = isRecord(paramsInput) ? paramsInput : {};
      const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
      const server = firstString(toolCall, 'server') ?? firstString(params, 'server');
      const explicitTool = firstString(toolCall, 'tool');
      let wireName =
        firstString(toolCall, 'name', 'toolName') ?? firstString(params, 'toolName', 'name') ?? '';
      if (wireName.length === 0 && server === undefined && explicitTool !== undefined) {
        wireName = explicitTool;
      }
      if (wireName.length === 0 && server && explicitTool) {
        wireName = `mcp__${server}__${explicitTool}`;
      }
      if (wireName.length === 0) wireName = firstString(toolCall, 'title') ?? 'unknown_tool';
      const kind = firstString(toolCall, 'kind') ?? '';
      const permissionIdentity = parseHarnessToolIdentity(
        wireName,
        server !== undefined && explicitTool !== undefined
          ? { server, tool: explicitTool }
          : undefined,
      );
      const category =
        permissionIdentity.source.kind === 'mcp'
          ? 'mcp'
          : (ACP_KIND_CATEGORY[kind] ?? permissionIdentity.category);
      const outcome = await handleHarnessPermission(
        {
          wireName,
          ...(server !== undefined && explicitTool !== undefined
            ? { server, tool: explicitTool }
            : {}),
          arguments: toolCall.rawInput ?? params.arguments ?? params.input ?? toolCall.input,
          ...(category !== undefined ? { category } : {}),
        },
        {
          ...(task.tier !== 'no_tools' && deps.permissionHandler !== undefined
            ? { handler: deps.permissionHandler }
            : {}),
          collector,
          ...(deps.reporter !== undefined ? { reporter: deps.reporter } : {}),
          secrets,
          nextRequestId: nextPermissionId,
        },
      );
      const options = Array.isArray(params.options) ? params.options : [];
      const optionId = selectPermissionOption(options, outcome.decision);
      sendJson({
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          outcome: optionId !== null ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
        },
      });
    };

    const startPermissionRequest = (rpcId: string | number, params: unknown): void => {
      const promise = handlePermissionRequest(rpcId, params)
        .catch((error: unknown) => {
          deps.reporter?.(error, { phase: 'acp_permission_request' });
          sendJson({
            jsonrpc: '2.0',
            id: rpcId,
            error: { code: -32603, message: 'Permission handling failed' },
          });
        })
        .then(() => undefined);
      pendingPermissions.push(promise);
    };

    const handleIncoming = (event: JsonObject): void => {
      if (event.jsonrpc !== '2.0') {
        protocolFail('ACP JSON-RPC header was invalid');
        return;
      }
      const hasId = typeof event.id === 'number' || typeof event.id === 'string';
      const hasResult = Object.hasOwn(event, 'result');
      const hasError = Object.hasOwn(event, 'error');
      if (hasId && (hasResult || hasError)) {
        if (typeof event.id !== 'number') {
          protocolFail('ACP response id was not a number');
          return;
        }
        const entry = pendingRpc.get(event.id);
        if (!entry) {
          protocolFail('ACP response did not match a pending request');
          return;
        }
        clearTimeout(entry.timer);
        pendingRpc.delete(event.id);
        if (hasError) {
          const errorRecord = isRecord(event.error) ? event.error : {};
          const message = typeof errorRecord.message === 'string' ? errorRecord.message : '';
          entry.reject(new AcpRpcError(message));
        } else if (hasResult) {
          entry.resolve(event.result);
        } else {
          entry.reject(new AcpProtocolError('ACP response had no result'));
          protocolFail('ACP response had no result');
        }
        return;
      }
      if (typeof event.method !== 'string' || event.method.length === 0) {
        protocolFail('ACP message had no method or response payload');
        return;
      }
      if (event.id !== undefined && event.id !== null) {
        if (typeof event.id !== 'number' && typeof event.id !== 'string') {
          protocolFail('ACP server request id was invalid');
          return;
        }
        if (event.method === 'session/request_permission') {
          startPermissionRequest(event.id, event.params);
          return;
        }
        sendJson({
          jsonrpc: '2.0',
          id: event.id,
          error: { code: -32601, message: 'Method not supported by Ophinion' },
        });
        return;
      }
      if (event.method === 'session/update') {
        handleSessionUpdate(event.params);
      }
    };

    const sendRequest = (method: string, params: unknown): Promise<unknown> => {
      if (protocolFailed) {
        return Promise.reject(new AcpProtocolError('ACP protocol already failed'));
      }
      const deferred = createDeferred<unknown>();
      nextRpcId += 1;
      const id = nextRpcId;
      const configuredTimeout = task.timeoutMs ?? deps.timeoutMs ?? config.timeoutMs;
      const timeoutMs =
        configuredTimeout !== undefined && configuredTimeout > 0
          ? Math.min(configuredTimeout, ACP_REQUEST_TIMEOUT_MS)
          : ACP_REQUEST_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (!pendingRpc.has(id)) return;
        pendingRpc.delete(id);
        deferred.reject(new AcpTimeoutError());
      }, timeoutMs);
      timer.unref?.();
      pendingRpc.set(id, {
        resolve: deferred.resolve,
        reject: deferred.reject,
        timer,
        method,
      });
      if (!sendJson({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        deferred.reject(new AcpTransportError('ACP process is not running'));
      }
      return deferred.promise;
    };

    const sendCancel = (): void => {
      if (sessionId === null || !harness?.running) return;
      sendJson({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    };

    const runProtocol = async (): Promise<void> => {
      const initResult = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      });
      if (!isRecord(initResult)) throw new AcpProtocolError('initialize result was not an object');
      const agentCapabilities = isRecord(initResult.agentCapabilities)
        ? initResult.agentCapabilities
        : {};
      const supportsMcp = acpSupportsMcp(agentCapabilities, initResult);
      const mcpServers: unknown[] = [];
      if (task.mcpEndpoint && task.tier !== 'no_tools') {
        if (!supportsMcp) {
          explicitError = createLlmErrorEnvelope({
            code: 'unsupported',
            message: 'ACP agent does not support MCP servers',
          });
          return;
        }
        mcpServers.push({
          name: task.mcpEndpoint.serverName ?? 'ophinion',
          type: 'http',
          url: task.mcpEndpoint.url,
          headers: [{ name: 'Authorization', value: `Bearer ${task.mcpEndpoint.token}` }],
        });
      }
      const sessionResult = await sendRequest('session/new', {
        cwd: task.cwd,
        mcpServers,
      });
      if (
        !isRecord(sessionResult) ||
        typeof sessionResult.sessionId !== 'string' ||
        sessionResult.sessionId.length === 0
      ) {
        throw new AcpProtocolError('session/new result was missing a session id');
      }
      sessionId = sessionResult.sessionId;
      const promptResult = await sendRequest('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: task.prompt }],
      });
      if (!isRecord(promptResult))
        throw new AcpProtocolError('session/prompt result was not an object');
      if (isRecord(promptResult.usage)) applyUsage(promptResult.usage);
      const stopReason = firstString(promptResult, 'stopReason') ?? '';
      if (stopReason === 'end_turn') {
        if (!finalEmitted) {
          finalEmitted = true;
          final = { text: outputParts.join('') };
          collector.push({ type: 'final', text: final.text });
        }
      } else if (stopReason === 'cancelled') {
        explicitError = createLlmErrorEnvelope({
          code: 'llm_cancelled',
          message: 'ACP agent cancelled the prompt',
        });
      } else if (stopReason === 'max_tokens') {
        explicitError = createLlmErrorEnvelope({
          code: 'llm_budget_exhausted',
          message: 'ACP agent reached its token limit',
        });
      } else if (stopReason === 'refusal') {
        explicitError = createLlmErrorEnvelope({
          code: 'permission_denied',
          message: 'ACP agent refused the request',
        });
      } else {
        throw new AcpProtocolError('session/prompt returned an unknown stop reason');
      }
    };

    const processEnv = deps.env ?? config.env;
    const processAllowlist = invocation.envAllowlist ?? config.envAllowlist;
    const process = new HarnessProcess({
      command: invocation.command,
      args: invocation.args,
      cwd: invocation.cwd,
      ...(processEnv !== undefined ? { env: processEnv } : {}),
      ...(processAllowlist !== undefined ? { envAllowlist: processAllowlist } : {}),
      ...(invocation.envOverrides !== undefined ? { envOverrides: invocation.envOverrides } : {}),
      closeStdin: false,
      ...(invocation.timeoutMs !== undefined ? { timeoutMs: invocation.timeoutMs } : {}),
      ...(invocation.killGraceMs !== undefined ? { killGraceMs: invocation.killGraceMs } : {}),
      ...(deps.port !== undefined ? { port: deps.port } : {}),
      ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.reporter !== undefined ? { reporter: deps.reporter } : {}),
      ...(task.signal !== undefined ? { signal: task.signal } : {}),
      onEvent: handleIncoming,
      onTimeout: sendCancel,
      onCancel: sendCancel,
    });
    harness = process;
    const processPromise = process.start();
    void processPromise.then(() => {
      rejectPending(new AcpTransportError('ACP process exited before the request completed'));
    });

    let protocolException: unknown = null;
    try {
      await runProtocol();
    } catch (error) {
      protocolException = error;
    }
    await Promise.allSettled(pendingPermissions);
    if (protocolException !== null) {
      if (protocolException instanceof AcpProtocolError) {
        if (!protocolFailed) process.failProtocol(protocolException.message);
        explicitError ??= createLlmErrorEnvelope({
          code: 'provider_protocol_error',
          message: 'ACP agent returned a malformed protocol response',
        });
      } else if (protocolException instanceof AcpRpcError) {
        explicitError ??=
          mapHarnessFailureText(protocolException.message) ??
          createLlmErrorEnvelope({
            code: 'llm_unavailable',
            message: 'ACP agent rejected the request',
          });
      } else if (protocolException instanceof AcpTimeoutError) {
        explicitError ??= createLlmErrorEnvelope({
          code: 'llm_timeout',
          message: 'ACP agent request timed out',
        });
      } else if (protocolException instanceof AcpTransportError) {
        explicitError ??= createLlmErrorEnvelope({
          code: 'provider_protocol_error',
          message: 'ACP process exited before the request completed',
        });
      } else {
        deps.reporter?.(protocolException, { phase: 'acp_protocol' });
        explicitError ??= createLlmErrorEnvelope({
          code: 'internal',
          message: 'ACP request failed',
        });
      }
    }
    process.closeStdin();
    await process.shutdown();
    const processResult = await processPromise;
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

  /* eslint-enable sonarjs/cognitive-complexity */
  const probe = async (deps: HarnessProbeDeps = {}): Promise<HarnessProbeResult> => {
    const probeResult = await probeHarnessExecutable(
      {
        command,
        versionArgs: ['--version'],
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
    const capabilities = acpCapabilities(config);
    if (
      probeResult.version === undefined ||
      !supportsMinimumVersion(probeResult.version, ACP_MINIMUM_MCP_VERSION)
    ) {
      capabilities.coreMcpTools = false;
    }
    return { ...probeResult, capabilities };
  };

  return {
    type: 'acp',
    capabilities: () => acpCapabilities(config),
    probe,
    buildInvocation,
    run,
  };
}
