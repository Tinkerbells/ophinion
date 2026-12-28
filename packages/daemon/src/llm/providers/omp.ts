import { join } from 'node:path';
import {
  LLM_CATALOG_MAX_MODELS,
  LLM_LABEL_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  type CatalogModel,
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
  harnessTaskSecrets,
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
  type HarnessFileWrite,
  type HarnessInvocation,
  type HarnessProbeDeps,
  type HarnessProbeResult,
  type HarnessRunDeps,
  type HarnessRunResult,
  type HarnessRunTask,
  type HarnessStreamControl,
  type ParsedHarnessTool,
} from './harness-process.js';

export type OmpMode = 'rpc' | 'headless';
export interface OmpAdapterConfig extends HarnessAdapterConfigBase {
  mode?: OmpMode;
}

export const OMP_DEFAULT_COMMAND = 'omp';
export const OMP_MCP_TOKEN_ENV = 'OPHINION_MCP_TOKEN';
export const OMP_MCP_URL_ENV = 'OPHINION_MCP_URL';
export const OMP_MCP_SERVER_ENV = 'OPHINION_MCP_SERVER';
/** Exact OMP release whose real local dry run verified the isolated MCP catalog contract. */
export const OMP_ISOLATED_MCP_VERSION = '19.8.14';
/** CLI flags required for the verified isolated task-MCP invocation. */
export const OMP_ISOLATED_MCP_FLAGS = [
  '--mode',
  '--no-session',
  '--no-title',
  '--model',
  '--thinking',
  '--system-prompt',
  '--tools',
  '--only-mcp',
  '--no-extensions',
  '--no-skills',
  '--no-rules',
  '--no-context-files',
  '--no-lsp',
  '--no-pty',
  '--no-judge',
  '--no-spotlight',
] as const;
const OMP_MINIMUM_NO_TOOLS_VERSION = '19.8.14';
const OMP_PROMPT_ID = 'ophinion-prompt-1';
const OMP_AUTO_QA_ENV = 'PI_AUTO_QA';
const OMP_ISOLATED_SYSTEM_PROMPT =
  'You are a careful tutor. Follow the task instructions and use only the provided tools.';
const OMP_NO_TOOLS_ARGS = [
  '--no-tools',
  '--no-lsp',
  '--no-extensions',
  '--no-skills',
  '--no-rules',
  '--no-context-files',
] as const;
function readOmpBoolean(
  entry: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
): boolean | undefined {
  const camel = entry[camelKey];
  if (typeof camel === 'boolean') return camel;
  const snake = entry[snakeKey];
  return typeof snake === 'boolean' ? snake : undefined;
}

function readOmpModelId(entry: Record<string, unknown>): string | undefined {
  const selector = firstString(entry, 'selector')?.trim();
  if (selector !== undefined && selector.length > 0) return selector;
  const provider = firstString(entry, 'provider')?.trim();
  const rawId = firstString(entry, 'id')?.trim();
  if (provider !== undefined && provider.length > 0 && rawId !== undefined && rawId.length > 0) {
    return `${provider}/${rawId}`;
  }
  return rawId !== undefined && rawId.length > 0 ? rawId : undefined;
}

function readOmpPositiveInt(
  entry: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = firstNumber(entry, key);
    if (value !== undefined && Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

function readOmpThinkingOptions(entry: Record<string, unknown>): string[] | undefined {
  let raw: unknown;
  if (Array.isArray(entry.thinking)) raw = entry.thinking;
  else if (Array.isArray(entry.thinkingOptions)) raw = entry.thinkingOptions;
  else if (Array.isArray(entry.thinking_options)) raw = entry.thinking_options;
  if (!Array.isArray(raw)) return undefined;
  const thinking: string[] = [];
  for (const value of raw) {
    if (thinking.length >= 64) break;
    if (
      typeof value === 'string' &&
      value.trim().length > 0 &&
      value.length <= LLM_LABEL_MAX_LENGTH
    ) {
      thinking.push(value);
    }
  }
  return thinking.length > 0 ? thinking : undefined;
}

function ompModelFromEntry(entry: Record<string, unknown>): CatalogModel | undefined {
  const id = readOmpModelId(entry);
  if (id === undefined || id.length > LLM_MODEL_ID_MAX_LENGTH) return undefined;
  const rawLabel = firstString(entry, 'label', 'displayName', 'display_name', 'name')?.trim();
  const label =
    rawLabel !== undefined && rawLabel.length > 0
      ? rawLabel.slice(0, LLM_LABEL_MAX_LENGTH)
      : id.slice(0, LLM_LABEL_MAX_LENGTH);
  const model: CatalogModel = {
    id,
    label,
    supportsTools: readOmpBoolean(entry, 'supportsTools', 'supports_tools') ?? true,
  };
  const contextWindow = readOmpPositiveInt(entry, [
    'contextWindow',
    'context_window',
    'contextLength',
    'context_length',
  ]);
  if (contextWindow !== undefined) model.contextWindow = contextWindow;
  const maxOutputTokens = readOmpPositiveInt(entry, ['maxOutputTokens', 'maxTokens', 'max_tokens']);
  if (maxOutputTokens !== undefined) model.maxOutputTokens = maxOutputTokens;
  const structured = readOmpBoolean(
    entry,
    'supportsStructuredOutput',
    'supports_structured_output',
  );
  if (structured !== undefined) model.supportsStructuredOutput = structured;
  const vision = readOmpBoolean(entry, 'supportsVision', 'supports_vision');
  if (vision !== undefined) model.supportsVision = vision;
  const thinking = readOmpThinkingOptions(entry);
  if (thinking !== undefined) model.thinkingOptions = thinking;
  return model;
}

function parseOmpModelsFromOutput(result: HarnessRunResult): CatalogModel[] | undefined {
  if (result.spawnErrorCode !== undefined || result.timedOut || result.exitCode !== 0) {
    return undefined;
  }
  if (result.error !== null || result.stdoutTruncated) return undefined;
  const stdout = result.stdout.trim();
  if (stdout.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.models)) return undefined;
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.models) {
    if (models.length >= LLM_CATALOG_MAX_MODELS) break;
    if (!isRecord(entry)) continue;
    const model = ompModelFromEntry(entry);
    if (model === undefined || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  if (parsed.models.length > 0 && models.length === 0) return undefined;
  return models;
}

function resolveOmpMode(config: OmpAdapterConfig): OmpMode {
  if (config.mode === 'rpc') return 'rpc';
  if (config.mode === 'headless') return 'headless';
  const setting = config.settings?.mode;
  if (setting === 'rpc') return 'rpc';
  if (setting === 'headless') return 'headless';
  return 'rpc';
}

function ompCapabilities(config: OmpAdapterConfig): ProviderCapabilities {
  // Both the JSONL no_tools path and workspace rpc/headless paths emit text and displayable
  // reasoning deltas (thinking_delta) separately. coreMcpTools is enabled only after the
  // isolated task-MCP capability contract is probed; ordinary MCP support is not assumed.
  return {
    structuredOutput: false,
    streaming: true,
    reasoningStream: true,
    vision: false,
    toolCalling: false,
    harnessTools: true,
    coreMcpTools: false,
    webTools: false,
    toolCategories: ['web', 'shell', 'files', 'mcp', 'other'],
    permissionTiers: config.hostConsent
      ? ['no_tools', 'workspace', 'host']
      : ['no_tools', 'workspace'],
    usageReporting: true,
    costReporting: true,
    modelDiscovery: true,
  };
}

function helpDeclaresFlag(helpText: string, flag: string): boolean {
  return new RegExp(`(?:^|\\s)${flag}(?==|\\s)`).test(helpText);
}

/**
 * The isolated tutor path is enabled only for the exact OMP release and CLI contract
 * verified by a real local dry run. Version/help alone are not treated as proof by
 * themselves; any other release remains on the safe no-tools path.
 */
export function ompSupportsIsolatedMcp(
  version: string | undefined,
  helpText: string | undefined,
): boolean {
  if (version !== OMP_ISOLATED_MCP_VERSION || helpText === undefined) return false;
  return OMP_ISOLATED_MCP_FLAGS.every((flag) => helpDeclaresFlag(helpText, flag));
}

function sanitizeOmpMcpPart(value: string, fallback: string): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_');
  let start = 0;
  while (start < normalized.length && normalized[start] === '_') start += 1;
  let end = normalized.length;
  while (end > start && normalized[end - 1] === '_') end -= 1;
  const trimmed = normalized.slice(start, end);
  return trimmed.length > 0 ? trimmed : fallback;
}

/** Mirrors OMP 19.8.14's minted MCP tool alias: mcp__<server>_<tool>. */
export function ompMcpToolName(serverName: string, toolName: string): string {
  const server = sanitizeOmpMcpPart(serverName, 'server');
  const sanitizedTool = sanitizeOmpMcpPart(toolName, 'tool');
  const serverPrefix = `${server}_`;
  const tool = sanitizedTool.startsWith(serverPrefix)
    ? sanitizedTool.slice(serverPrefix.length)
    : sanitizedTool;
  return `mcp__${server}_${tool}`;
}

function ompIsolatedToolNames(task: HarnessRunTask): string[] {
  if (!task.mcpEndpoint) {
    throw new HarnessInvocationError(
      'unauthorized',
      'Oh My Pi isolated MCP requires a task-scoped MCP endpoint',
    );
  }
  if (!task.mcpToolNames || task.mcpToolNames.length === 0) {
    throw new HarnessInvocationError(
      'unauthorized',
      'Oh My Pi isolated MCP requires explicit task tool names',
    );
  }
  const serverName = task.mcpEndpoint.serverName ?? 'ophinion';
  if (!/^[a-zA-Z0-9_.-]{1,100}$/.test(serverName)) {
    throw new HarnessInvocationError('unauthorized', 'Oh My Pi MCP server name is invalid');
  }
  const names: string[] = [];
  for (const wireName of task.mcpToolNames) {
    if (typeof wireName !== 'string' || wireName.length === 0 || wireName.length > 128) {
      throw new HarnessInvocationError('unauthorized', 'Oh My Pi MCP tool name is invalid');
    }
    const minted = ompMcpToolName(serverName, wireName);
    if (minted.length > 64) {
      throw new HarnessInvocationError('unauthorized', 'Oh My Pi MCP tool name is too long');
    }
    if (!names.includes(minted)) names.push(minted);
  }
  if (names.length === 0) {
    throw new HarnessInvocationError(
      'unauthorized',
      'Oh My Pi isolated MCP requires explicit task tool names',
    );
  }
  return names;
}

function ompIsolatedConfigFile(task: HarnessRunTask): HarnessFileWrite {
  const endpoint = task.mcpEndpoint;
  if (!endpoint) {
    throw new HarnessInvocationError(
      'unauthorized',
      'Oh My Pi isolated MCP requires a task-scoped MCP endpoint',
    );
  }
  const serverName = endpoint.serverName ?? 'ophinion';
  return {
    path: join(task.cwd, '.omp', 'mcp.json'),
    mode: 0o600,
    content: `${JSON.stringify(
      {
        mcpServers: {
          [serverName]: {
            type: 'http',
            url: endpoint.url,
            headers: { Authorization: `Bearer ${endpoint.token}` },
            enabled: true,
            instructions: false,
          },
        },
      },
      null,
      2,
    )}\n`,
  };
}

function ompToolIdentity(name: string, task: HarnessRunTask): ParsedHarnessTool {
  if (task.isolatedMcp === true && task.mcpEndpoint) {
    const serverName = task.mcpEndpoint.serverName ?? 'ophinion';
    for (const wireName of task.mcpToolNames ?? []) {
      if (ompMcpToolName(serverName, wireName) === name) {
        return parseHarnessToolIdentity(name, { server: serverName, tool: wireName });
      }
    }
    const prefix = `mcp__${sanitizeOmpMcpPart(serverName, 'server')}_`;
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return parseHarnessToolIdentity(name, {
        server: serverName,
        tool: name.slice(prefix.length),
      });
    }
  }
  return parseHarnessToolIdentity(name);
}

function ompPreapprovedTools(task: HarnessRunTask): string[] {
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

function interpretOmpAuth(
  result: HarnessRunResult,
  expectedModel?: string,
): 'authenticated' | 'unauthenticated' | null {
  if (result.spawnErrorCode !== undefined) return null;
  const text = `${result.stdout}\n${result.stderr}`.toLowerCase();
  if (result.exitCode !== 0 || result.error !== null || result.stdoutTruncated) {
    return 'unauthenticated';
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout.trim());
    if (isRecord(parsed) && Array.isArray(parsed.models)) {
      if (parsed.models.length === 0) return 'unauthenticated';
      const hasUsableModel = parsed.models.some((entry) => {
        if (!isRecord(entry)) return false;
        const id = readOmpModelId(entry);
        return id !== undefined && id.length <= LLM_MODEL_ID_MAX_LENGTH;
      });
      if (!hasUsableModel) return 'unauthenticated';
      if (expectedModel === undefined || !expectedModel.includes('/')) return 'authenticated';
      const separator = expectedModel.indexOf('/');
      const provider = expectedModel.slice(0, separator);
      const id = expectedModel.slice(separator + 1);
      const matched = parsed.models.some(
        (model) =>
          isRecord(model) &&
          (model.selector === expectedModel || (model.provider === provider && model.id === id)),
      );
      return matched ? 'authenticated' : 'unauthenticated';
    }
  } catch {
    // Non-JSON probe output falls through to the text checks.
  }
  if (
    text.includes('"models":[]') ||
    text.includes('no models available') ||
    text.includes('not authenticated') ||
    text.includes('not logged in') ||
    text.includes('"authenticated":false') ||
    text.includes('"loggedin":false')
  ) {
    return 'unauthenticated';
  }
  if (text.includes('"models":[') || text.includes('logged in')) return 'authenticated';
  return 'unauthenticated';
}

function extractAssistantText(message: unknown): string {
  if (!isRecord(message) || !Array.isArray(message.content)) return '';
  const parts: string[] = [];
  for (const block of message.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

function lastAssistantMessage(messages: unknown): JsonObject | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isRecord(message) && message.role === 'assistant') return message as JsonObject;
  }
  return undefined;
}

interface OmpUsageTotals {
  input: number;
  output: number;
  total: number;
  cost: number;
  hasInput: boolean;
  hasOutput: boolean;
  hasTotal: boolean;
  hasCost: boolean;
}

function readAssistantUsage(message: JsonObject, totals: OmpUsageTotals): boolean {
  const raw = isRecord(message.usage) ? message.usage : undefined;
  if (!raw) return false;
  const input = firstNumber(raw, 'input', 'inputTokens', 'input_tokens');
  const output = firstNumber(raw, 'output', 'outputTokens', 'output_tokens');
  const cacheRead = firstNumber(raw, 'cacheRead', 'cache_read');
  const cacheWrite = firstNumber(raw, 'cacheWrite', 'cache_write');
  const total = firstNumber(raw, 'totalTokens', 'total_tokens');
  const costRecord = isRecord(raw.cost) ? raw.cost : undefined;
  const cost = costRecord
    ? firstNumber(costRecord, 'total')
    : firstNumber(raw, 'costUsd', 'cost_usd', 'cost');
  const hasTokens =
    input !== undefined ||
    output !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined ||
    total !== undefined;
  if (!hasTokens && cost === undefined) return false;
  if (input !== undefined || cacheRead !== undefined || cacheWrite !== undefined) {
    totals.input += (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    totals.hasInput = true;
  }
  if (output !== undefined) {
    totals.output += output;
    totals.hasOutput = true;
  }
  if (total !== undefined) {
    totals.total += total;
    totals.hasTotal = true;
  } else if (hasTokens) {
    totals.total += (input ?? 0) + (output ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    totals.hasTotal = true;
  }
  if (cost !== undefined) {
    totals.cost += cost;
    totals.hasCost = true;
  }
  return true;
}

export function createOmpAdapter(config: OmpAdapterConfig = {}): HarnessAdapter {
  const command = resolveHarnessCommand(config, OMP_DEFAULT_COMMAND);
  const model = resolveHarnessModel(config);
  const configuredMode = resolveOmpMode(config);
  let probedVersion: string | undefined;
  let probedIsolatedMcp = false;
  let isolatedProbeChecked = false;

  // eslint-disable-next-line sonarjs/cognitive-complexity -- tier and grant flag mapping
  const buildInvocation = (task: HarnessRunTask): HarnessInvocation => {
    if (task.tier === 'host' && !config.hostConsent) {
      throw new HarnessInvocationError(
        'unauthorized',
        'Oh My Pi host permission tier requires explicit consent',
      );
    }
    const taskModel = task.model ?? model;
    const timeoutMs = task.timeoutMs ?? config.timeoutMs;
    const isolatedMcp = task.isolatedMcp === true;

    if (isolatedMcp) {
      if (!probedIsolatedMcp) {
        throw new HarnessInvocationError(
          'unauthorized',
          'Oh My Pi isolated MCP capability has not been verified',
        );
      }
      if (config.extraArgs && config.extraArgs.length > 0) {
        throw new HarnessInvocationError(
          'unauthorized',
          'Oh My Pi isolated MCP does not allow extra arguments',
        );
      }
      const toolNames = ompIsolatedToolNames(task);
      const serverName = task.mcpEndpoint?.serverName ?? 'ophinion';
      const args: string[] = ['--mode', 'rpc', '--no-session', '--no-title'];
      if (taskModel !== undefined) args.push('--model', taskModel);
      if (task.reasoningLevel !== undefined) args.push(`--thinking=${task.reasoningLevel}`);
      args.push(
        '--system-prompt',
        OMP_ISOLATED_SYSTEM_PROMPT,
        '--tools',
        toolNames.join(','),
        '--only-mcp',
        serverName,
        '--no-extensions',
        '--no-skills',
        '--no-rules',
        '--no-context-files',
        '--no-lsp',
        '--no-pty',
        '--no-judge',
        '--no-spotlight',
      );
      return {
        command,
        args,
        cwd: task.cwd,
        stdin: `${JSON.stringify({ type: 'prompt', id: OMP_PROMPT_ID, message: task.prompt })}\n`,
        closeStdin: false,
        files: [ompIsolatedConfigFile(task)],
        envOverrides: { ...(task.envOverrides ?? {}), [OMP_AUTO_QA_ENV]: '0' },
        ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(config.killGraceMs !== undefined ? { killGraceMs: config.killGraceMs } : {}),
      };
    }

    const noTools = task.tier === 'no_tools';

    if (noTools) {
      if (
        probedVersion !== undefined &&
        !supportsMinimumVersion(probedVersion, OMP_MINIMUM_NO_TOOLS_VERSION)
      ) {
        throw new HarnessInvocationError(
          'unauthorized',
          'Oh My Pi version does not enforce no_tools restrictions',
        );
      }
      if (config.extraArgs && config.extraArgs.length > 0) {
        throw new HarnessInvocationError(
          'unauthorized',
          'Oh My Pi no_tools does not allow extra arguments',
        );
      }
      const args: string[] =
        configuredMode === 'rpc' ? ['--mode', 'rpc'] : ['-p', '--mode', 'json'];
      args.push('--no-session', '--no-title');
      if (taskModel !== undefined) args.push('--model', taskModel);
      if (task.reasoningLevel !== undefined) args.push(`--thinking=${task.reasoningLevel}`);
      args.push(...OMP_NO_TOOLS_ARGS);
      const stdin =
        configuredMode === 'rpc'
          ? `${JSON.stringify({ type: 'prompt', id: OMP_PROMPT_ID, message: task.prompt })}\n`
          : task.prompt;
      return {
        command,
        args,
        cwd: task.cwd,
        stdin,
        closeStdin: configuredMode !== 'rpc',
        envOverrides: { ...(task.envOverrides ?? {}) },
        ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(config.killGraceMs !== undefined ? { killGraceMs: config.killGraceMs } : {}),
      };
    }

    const args: string[] =
      configuredMode === 'rpc'
        ? ['--rpc', '--output-format', 'jsonl']
        : ['--headless', '--output-format', 'jsonl'];
    if (taskModel !== undefined) args.push('--model', taskModel);
    if (task.reasoningLevel !== undefined) args.push(`--thinking=${task.reasoningLevel}`);
    args.push('--permission-mode', task.tier === 'workspace' ? 'workspace' : 'host');
    args.push(task.network ? '--network' : '--no-network');
    for (const tool of ompPreapprovedTools(task)) args.push('--allowed-tool', tool);

    const envOverrides: Record<string, string> = { ...(task.envOverrides ?? {}) };
    if (task.mcpEndpoint) {
      envOverrides[OMP_MCP_URL_ENV] = task.mcpEndpoint.url;
      envOverrides[OMP_MCP_TOKEN_ENV] = task.mcpEndpoint.token;
      envOverrides[OMP_MCP_SERVER_ENV] = task.mcpEndpoint.serverName ?? 'ophinion';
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
      envOverrides,
      ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(config.killGraceMs !== undefined ? { killGraceMs: config.killGraceMs } : {}),
    };
  };

  const probeVersion = async (deps: HarnessRunDeps): Promise<void> => {
    const probeResult = await probeHarnessExecutable(
      { command, versionArgs: ['--version'] },
      {
        ...(deps.port !== undefined ? { port: deps.port } : {}),
        ...(config.env !== undefined ? { env: config.env } : {}),
        ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
        ...(config.probeTimeoutMs !== undefined ? { timeoutMs: config.probeTimeoutMs } : {}),
      },
    );
    probedVersion = probeResult.version;
  };

  const probeIsolation = async (deps: HarnessRunDeps): Promise<void> => {
    const probeResult = await probeHarnessExecutable(
      { command, versionArgs: ['--version'], helpArgs: ['--help'] },
      {
        ...(deps.port !== undefined ? { port: deps.port } : {}),
        ...(config.env !== undefined ? { env: config.env } : {}),
        ...(config.envAllowlist !== undefined ? { envAllowlist: config.envAllowlist } : {}),
        ...(config.probeTimeoutMs !== undefined ? { timeoutMs: config.probeTimeoutMs } : {}),
      },
    );
    probedVersion = probeResult.version;
    probedIsolatedMcp = ompSupportsIsolatedMcp(probeResult.version, probeResult.helpText);
    isolatedProbeChecked = true;
  };

  /* eslint-disable sonarjs/cognitive-complexity -- no_tools JSONL and legacy event paths */
  const run = async (
    task: HarnessRunTask,
    deps: HarnessRunDeps = {},
  ): Promise<HarnessAdapterRunResult> => {
    let runTask: HarnessRunTask = task;
    if (task.isolatedMcp === true) {
      if (!isolatedProbeChecked) await probeIsolation(deps);
      if (
        !probedIsolatedMcp ||
        !task.mcpEndpoint ||
        !task.mcpToolNames ||
        task.mcpToolNames.length === 0
      ) {
        // Refuse tutor dispatch when the verified isolation contract is unavailable;
        // ordinary no_tools tasks remain on the plain no-tools path.
        return failedAdapterRunResult(
          createLlmErrorEnvelope({
            code: 'unauthorized',
            message: 'Oh My Pi isolated MCP capability is unavailable',
          }),
        );
      }
      runTask = { ...task, tier: 'no_tools', network: false, preapproved: [] };
    }
    if (runTask.tier === 'no_tools' && probedVersion === undefined) await probeVersion(deps);
    if (
      runTask.tier === 'no_tools' &&
      (probedVersion === undefined ||
        !supportsMinimumVersion(probedVersion, OMP_MINIMUM_NO_TOOLS_VERSION))
    ) {
      return failedAdapterRunResult(
        createLlmErrorEnvelope({
          code: 'unauthorized',
          message: 'Oh My Pi version does not enforce no_tools restrictions',
        }),
      );
    }
    let invocation: HarnessInvocation;
    try {
      invocation = buildInvocation(runTask);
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
    const nextPermissionId = createRequestIdFactory('omp-permission');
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

    const secrets = harnessTaskSecrets(runTask);

    if (runTask.tier === 'no_tools') {
      let errorEmitted = false;
      let finalEmitted = false;
      let terminalHandled = false;
      let latestAssistant: JsonObject | undefined;
      let currentAssistantHadTextDelta = false;
      let usageReported = false;
      const usageTotals: OmpUsageTotals = {
        input: 0,
        output: 0,
        total: 0,
        cost: 0,
        hasInput: false,
        hasOutput: false,
        hasTotal: false,
        hasCost: false,
      };

      const emitError = (error: LlmErrorEnvelope): void => {
        explicitError = error;
        if (!errorEmitted) {
          collector.push({ type: 'error', error });
          errorEmitted = true;
        }
      };

      const recordUsage = (message: JsonObject): void => {
        if (!readAssistantUsage(message, usageTotals)) return;
        usageReported = true;
        usage = updateTaskUsage(usage, {
          inputTokens: usageTotals.hasInput ? usageTotals.input : undefined,
          outputTokens: usageTotals.hasOutput ? usageTotals.output : undefined,
          totalTokens: usageTotals.hasTotal ? usageTotals.total : undefined,
          ...(usageTotals.hasCost ? { costUsd: usageTotals.cost } : {}),
        });
        collector.push({ type: 'usage', usage });
      };

      const finishSuccess = (assistant: JsonObject | undefined): void => {
        if (terminalHandled) return;
        terminalHandled = true;
        if (!usageReported && assistant) recordUsage(assistant);
        const stopReason = assistant
          ? firstString(assistant, 'stopReason', 'stop_reason')
          : undefined;
        if (stopReason === 'error') {
          emitError(
            mapHarnessErrorText(
              firstString(assistant ?? {}, 'errorMessage', 'error_message') ??
                'Oh My Pi request failed',
              'Oh My Pi request failed',
            ),
          );
          return;
        }
        if (stopReason === 'aborted') {
          emitError(
            createLlmErrorEnvelope({
              code: 'llm_cancelled',
              message: 'Oh My Pi run was aborted',
            }),
          );
          return;
        }
        const text = extractAssistantText(assistant) || outputParts.join('');
        final = { text };
        if (!finalEmitted) {
          collector.push({ type: 'final', text });
          finalEmitted = true;
        }
      };

      const onNoToolsEvent = (event: JsonObject, control: HarnessStreamControl): void => {
        const type = firstString(event, 'type') ?? '';
        if (type === 'message_start') {
          const message = isRecord(event.message) ? event.message : undefined;
          if (message?.role === 'assistant') currentAssistantHadTextDelta = false;
          return;
        }
        if (type === 'message_update') {
          const stream = isRecord(event.assistantMessageEvent)
            ? event.assistantMessageEvent
            : undefined;
          if (stream === undefined) return;
          if (stream.type === 'thinking_delta') {
            const reasoning = firstString(stream, 'delta') ?? '';
            if (reasoning.length === 0) return;
            const delta = boundOutputDelta(reasoning);
            collector.push({
              type: 'reasoning',
              delta: delta.delta,
              ...(delta.truncated ? { truncated: true } : {}),
            });
            return;
          }
          if (stream.type !== 'text_delta') return;
          const text = firstString(stream, 'delta') ?? '';
          if (text.length === 0) return;
          currentAssistantHadTextDelta = true;
          const delta = boundOutputDelta(text);
          outputParts.push(delta.delta);
          collector.push({
            type: 'output',
            delta: delta.delta,
            ...(delta.truncated ? { truncated: true } : {}),
          });
          return;
        }
        if (type === 'message_end') {
          const message = isRecord(event.message) ? event.message : undefined;
          if (message?.role !== 'assistant') return;
          const assistant = message as JsonObject;
          const text = extractAssistantText(assistant);
          if (text.length > 0 && !currentAssistantHadTextDelta) {
            const delta = boundOutputDelta(text);
            outputParts.push(delta.delta);
            collector.push({
              type: 'output',
              delta: delta.delta,
              ...(delta.truncated ? { truncated: true } : {}),
            });
          }
          currentAssistantHadTextDelta = false;
          latestAssistant = assistant;
          recordUsage(assistant);
          return;
        }
        if (
          type === 'tool_execution_start' ||
          type === 'tool_start' ||
          type === 'tool_call_started'
        ) {
          generatedCallId += 1;
          const callId =
            firstString(event, 'toolCallId', 'id', 'call_id') ?? `omp-tool-${generatedCallId}`;
          const name = firstString(event, 'toolName', 'name', 'tool_name') ?? 'unknown_tool';
          pushStart(callId, name, ompToolIdentity(name, runTask), control.clock());
          return;
        }
        if (
          type === 'tool_execution_end' ||
          type === 'tool_end' ||
          type === 'tool_result' ||
          type === 'tool_call_finished'
        ) {
          const callId = firstString(event, 'toolCallId', 'id', 'call_id') ?? '';
          const existing = callId.length > 0 ? starts.get(callId) : undefined;
          const name =
            firstString(event, 'toolName', 'name', 'tool_name') ?? existing?.name ?? 'unknown_tool';
          const identity = existing?.identity ?? ompToolIdentity(name, runTask);
          const effectiveCallId = callId.length > 0 ? callId : `omp-tool-${starts.size + 1}`;
          if (!existing) pushStart(effectiveCallId, name, identity, control.clock());
          const statusText = firstString(event, 'status') ?? '';
          const failed =
            event.isError === true ||
            event.is_error === true ||
            event.error !== undefined ||
            statusText === 'failed';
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
        if (type === 'turn_end') {
          const message = isRecord(event.message) ? event.message : undefined;
          if (message?.role === 'assistant') latestAssistant = message as JsonObject;
          return;
        }
        if (type === 'agent_end') {
          const assistant = lastAssistantMessage(event.messages) ?? latestAssistant;
          if (assistant !== undefined) latestAssistant = assistant;
          if (interactive === false && event.yielded !== false && event.isTerminal !== false) {
            finishSuccess(latestAssistant);
          }
          return;
        }
        if (type === 'prompt_result') {
          if (!interactive) return;
          const frameId = firstString(event, 'id');
          if (frameId !== undefined && frameId !== OMP_PROMPT_ID) return;
          const status = firstString(event, 'status');
          if (status === 'error') {
            terminalHandled = true;
            const errorRecord = isRecord(event.error) ? event.error : undefined;
            const message =
              (errorRecord !== undefined ? firstString(errorRecord, 'message') : undefined) ??
              'Oh My Pi prompt failed';
            const httpStatus =
              errorRecord !== undefined
                ? firstNumber(errorRecord, 'httpStatus', 'http_status')
                : undefined;
            emitError(
              httpStatus === 401 || httpStatus === 403
                ? createLlmErrorEnvelope({
                    code: 'llm_auth_failed',
                    message: 'Oh My Pi authentication failed',
                  })
                : mapHarnessErrorText(message, 'Oh My Pi prompt failed'),
            );
          } else if (status === 'aborted') {
            terminalHandled = true;
            emitError(
              createLlmErrorEnvelope({
                code: 'llm_cancelled',
                message: 'Oh My Pi run was aborted',
              }),
            );
          } else {
            finishSuccess(latestAssistant);
          }
          control.closeStdin();
          return;
        }
        if (type === 'response') {
          if (firstString(event, 'command') === 'prompt' && event.success === false) {
            terminalHandled = true;
            const message = firstString(event, 'error') ?? 'Oh My Pi command failed';
            emitError(mapHarnessErrorText(message, 'Oh My Pi command failed'));
            if (interactive) control.closeStdin();
          }
          return;
        }
        if (type === 'error') {
          const message = firstString(event, 'message', 'error') ?? 'Oh My Pi reported an error';
          emitError(mapHarnessErrorText(message, 'Oh My Pi reported an error'));
        }
      };

      const runDeps: HarnessRunDeps = {
        ...deps,
        ...(deps.env === undefined && config.env !== undefined ? { env: config.env } : {}),
        ...(deps.envAllowlist === undefined && config.envAllowlist !== undefined
          ? { envAllowlist: config.envAllowlist }
          : {}),
      };
      const { processResult } = await runHarnessStream(invocation, runDeps, {
        onEvent: (event, control) => onNoToolsEvent(event, control),
      });
      const fallback =
        explicitError === null && outputParts.length > 0
          ? { fallbackText: outputParts.join('') }
          : {};
      return finalizeHarnessAdapterRun({
        processResult,
        events: collector.events,
        eventsTruncated: collector.truncated,
        droppedEvents: collector.dropped,
        toolCallCount,
        final,
        usage,
        explicitError,
        ...fallback,
        redactSecrets: secrets,
      });
    }

    let currentAssistantHadTextDelta = false;
    const pushOutputText = (text: string): void => {
      if (text.length === 0) return;
      const delta = boundOutputDelta(text);
      outputParts.push(delta.delta);
      collector.push({
        type: 'output',
        delta: delta.delta,
        ...(delta.truncated ? { truncated: true } : {}),
      });
    };
    const pushReasoning = (reasoning: string): void => {
      if (reasoning.length === 0) return;
      const delta = boundOutputDelta(reasoning);
      collector.push({
        type: 'reasoning',
        delta: delta.delta,
        ...(delta.truncated ? { truncated: true } : {}),
      });
    };
    const onEvent = (event: JsonObject, control: HarnessStreamControl): void | Promise<void> => {
      const type = firstString(event, 'type') ?? '';
      if (type === 'output' || type === 'text_delta' || type === 'assistant_delta') {
        pushOutputText(firstString(event, 'text', 'delta') ?? '');
        return;
      }
      if (type === 'message_start') {
        const message = isRecord(event.message) ? event.message : undefined;
        if (message?.role === 'assistant') currentAssistantHadTextDelta = false;
        return;
      }
      if (type === 'message_update') {
        const stream = isRecord(event.assistantMessageEvent)
          ? event.assistantMessageEvent
          : undefined;
        if (stream?.type === 'thinking_delta') {
          pushReasoning(firstString(stream, 'delta') ?? '');
          return;
        }
        if (stream?.type !== 'text_delta') return;
        const text = firstString(stream, 'delta') ?? '';
        if (text.length > 0) {
          currentAssistantHadTextDelta = true;
          pushOutputText(text);
        }
        return;
      }
      if (type === 'message_end') {
        const message = isRecord(event.message) ? event.message : undefined;
        if (message?.role !== 'assistant') return;
        const text = extractAssistantText(message);
        if (text.length > 0 && !currentAssistantHadTextDelta) pushOutputText(text);
        currentAssistantHadTextDelta = false;
        return;
      }
      if (type === 'tool_call_started' || type === 'tool_start') {
        generatedCallId += 1;
        const callId = firstString(event, 'id', 'call_id') ?? `omp-tool-${generatedCallId}`;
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
      if (type === 'tool_call_finished' || type === 'tool_end' || type === 'tool_result') {
        const callId = firstString(event, 'id', 'call_id') ?? '';
        const existing = callId.length > 0 ? starts.get(callId) : undefined;
        const name = firstString(event, 'name', 'tool_name') ?? existing?.name ?? 'unknown_tool';
        const identity = existing?.identity ?? parseHarnessToolIdentity(name);
        const effectiveCallId = callId.length > 0 ? callId : `omp-tool-${starts.size + 1}`;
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
      if (type === 'result' || type === 'final' || type === 'done') {
        const text = firstString(event, 'text', 'result') ?? outputParts.join('');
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
        const message = firstString(event, 'message', 'error') ?? 'Oh My Pi reported an error';
        explicitError = mapHarnessErrorText(message, 'Oh My Pi reported an error');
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
  /* eslint-enable sonarjs/cognitive-complexity */

  const probe = async (deps: HarnessProbeDeps = {}): Promise<HarnessProbeResult> => {
    const probeResult = await probeHarnessExecutable(
      {
        command,
        versionArgs: ['--version'],
        authArgs: ['models', '--json', '--no-extensions'],
        helpArgs: ['--help'],
        interpretAuth: (result) => interpretOmpAuth(result, model),
        extractModels: parseOmpModelsFromOutput,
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
    probedVersion = probeResult.version;
    probedIsolatedMcp = ompSupportsIsolatedMcp(probeResult.version, probeResult.helpText);
    isolatedProbeChecked = true;
    const capabilities: ProviderCapabilities = {
      ...ompCapabilities(config),
      coreMcpTools: probedIsolatedMcp,
      isolatedMcpTools: probedIsolatedMcp,
    };
    if (
      probeResult.version === undefined ||
      !supportsMinimumVersion(probeResult.version, OMP_MINIMUM_NO_TOOLS_VERSION)
    ) {
      capabilities.permissionTiers = capabilities.permissionTiers.filter(
        (tier) => tier !== 'no_tools',
      );
    }
    return {
      status: probeResult.status,
      ...(probeResult.version !== undefined ? { version: probeResult.version } : {}),
      ...(probeResult.models !== undefined ? { models: probeResult.models } : {}),
      capabilities,
    };
  };

  return {
    type: 'omp',
    capabilities: (): ProviderCapabilities => ({
      ...ompCapabilities(config),
      coreMcpTools: probedIsolatedMcp,
      isolatedMcpTools: probedIsolatedMcp,
    }),
    probe,
    buildInvocation,
    run,
  };
}
