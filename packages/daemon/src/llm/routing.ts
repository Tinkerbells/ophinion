// Route validation and resolution: purpose routes, provider/model capability matching, tool
// policy/grants/source checks, fallback bounds and an immutable RouteSnapshot per task.

import {
  LLM_ID_MAX_LENGTH,
  LLM_MODEL_ID_MAX_LENGTH,
  LLM_PURPOSE_MAX_LENGTH,
  LLM_ROUTE_FALLBACK_MAX_COUNT,
  LLM_ROUTE_FALLBACK_MAX_DEPTH,
  LLM_ROUTING_MAX_PURPOSES,
  LLM_TASK_MAX_COST_USD,
  LLM_TIMESTAMP_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  createLlmErrorEnvelope,
  type CallerGrant,
  type CatalogModel,
  type LlmErrorCode,
  type LlmErrorEnvelope,
  type McpServerSnapshot,
  type ProviderConfigSnapshot,
  type ProviderCapabilities,
  type Route,
  type RouteFallbackSnapshot,
  type RouteSnapshot,
  type RoutingConfig,
  type TaskCapabilityRequirements,
  type TaskRequest,
  type TaskToolRequirements,
  type ToolCategory,
  type ToolGrants,
  type ToolGroupsSettings,
  type ToolPolicy,
  type ToolRef,
  type WebConfigSnapshot,
} from '@ophinion/protocol/llm';
import {
  chatHasTutor,
  EXERCISE_GENERATION_PURPOSE,
  gateToolGrants,
  intersectToolGrants,
  isCoreToolAllowed,
  isMcpToolAllowed,
  isPluginToolAllowed,
  isTutorDiscoveryToolName,
  narrowTutorToolNames,
  requestedRequiresTools,
  type ConsentSettings,
  type GatedGrants,
} from './grants.js';
import { supportsIsolatedTutorMcp } from './harness-execution.js';
import { isValidToolPolicyShape, toolRefKey } from './permissions.js';

export type RouteValidationCode =
  'invalid_request' | 'unauthorized' | 'no_compatible_provider' | 'provider_not_configured';

export interface RouteValidationIssue {
  path: string;
  code: RouteValidationCode;
  message: string;
}

export type RouteValidationResult = { ok: true } | { ok: false; errors: RouteValidationIssue[] };

export interface RoutingEnvironment {
  getRoutingConfig(): RoutingConfig | undefined;
  getProvider(configId: string): ProviderConfigSnapshot | undefined;
  getToolGroups(): ToolGroupsSettings;
  getConsents(): ConsentSettings;
  getMcpServers?(): ReadonlyMap<string, McpServerSnapshot>;
  getCoreToolNames?(): readonly string[] | undefined;
  getPluginTools?(): ReadonlyMap<string, readonly string[]> | undefined;
  getWebConfig?(): WebConfigSnapshot | undefined;
  getRouteGrants?(routeKey: string): ToolGrants;
  clock?: () => number;
}

export interface RouteResolveOptions {
  /** Explicit per-model approval for widget discovery tools; only for tutor turns. */
  discoveryGranted?: boolean;
  callerGrants?: readonly CallerGrant[] | undefined;
  routeGrants?: ToolGrants | undefined;
  taskGrantsCap?: ToolGrants | undefined;
  workspaceId?: string | null | undefined;
}

export interface RouteResolutionSuccess {
  ok: true;
  routeKey: string;
  snapshot: RouteSnapshot;
  provider: ProviderConfigSnapshot;
  model: CatalogModel;
  policy: ToolPolicy;
  grants: ToolGrants;
}

export interface RouteResolutionFailure {
  ok: false;
  code: RouteValidationCode;
  error: LlmErrorEnvelope;
}

export type RouteResolutionResult = RouteResolutionSuccess | RouteResolutionFailure;

interface RoutingEnvView {
  mcpServers: ReadonlyMap<string, McpServerSnapshot>;
  coreToolNames: readonly string[] | undefined;
  pluginTools: ReadonlyMap<string, readonly string[]> | undefined;
  webConfig: WebConfigSnapshot | undefined;
}

interface RouteTreeEntry {
  route: Route;
  path: string;
  depth: number;
}

interface RouteTree {
  entries: RouteTreeEntry[];
  maxDepth: number;
  count: number;
}

interface SelectedCandidate {
  provider: ProviderConfigSnapshot;
  model: CatalogModel;
  policy: ToolPolicy;
}

interface PolicyIntersectionFailure {
  ok: false;
  code: RouteValidationCode;
  message: string;
}

interface PolicyIntersectionSuccess {
  ok: true;
  policy: ToolPolicy;
}

const MAX_VALIDATION_ISSUES = 64;
const HARNESS_TIER_RANK = { no_tools: 0, workspace: 1, host: 2 } as const;
const WEB_TOOL_NAMES = ['web_search', 'web_read'] as const;
const MAX_POLICY_CORE_TOOLS = LLM_TOOL_LIST_MAX_COUNT;
const HARNESS_PROVIDER_TYPES: Record<string, true> = {
  'claude-code': true,
  codex: true,
  omp: true,
  pi: true,
  acp: true,
};

function toolRefLabel(ref: ToolRef): string {
  return ref.kind === 'mcp' ? `${ref.server}/${ref.tool}` : ref.name;
}

function defaultToolPolicy(): ToolPolicy {
  return { preapproved: [], unmatched: 'deny' };
}

function cloneToolRef(ref: ToolRef): ToolRef {
  return ref.kind === 'mcp'
    ? { kind: 'mcp', server: ref.server, tool: ref.tool }
    : { kind: 'tool', name: ref.name };
}

function clonePolicy(policy: ToolPolicy): ToolPolicy {
  const copy: ToolPolicy = {
    preapproved: policy.preapproved.map(cloneToolRef),
    unmatched: policy.unmatched,
  };
  if (policy.web !== undefined) copy.web = policy.web;
  if (policy.network !== undefined) copy.network = policy.network;
  if (policy.mcpServers !== undefined) copy.mcpServers = [...policy.mcpServers];
  if (policy.mcpTools !== undefined) {
    copy.mcpTools = policy.mcpTools.map((entry) => ({ server: entry.server, tool: entry.tool }));
  }
  if (policy.coreTools !== undefined) {
    copy.coreTools = Array.isArray(policy.coreTools) ? [...policy.coreTools] : policy.coreTools;
  }
  if (policy.pluginTools !== undefined) copy.pluginTools = [...policy.pluginTools];
  if (policy.harnessTier !== undefined) copy.harnessTier = policy.harnessTier;
  if (policy.denyMessage !== undefined) copy.denyMessage = policy.denyMessage;
  return copy;
}

function policyRequestsTools(policy: ToolPolicy): boolean {
  if (policy.web === true || policy.network === true) return true;
  if ((policy.mcpServers?.length ?? 0) > 0 || (policy.mcpTools?.length ?? 0) > 0) return true;
  if (policy.coreTools === true) return true;
  if (Array.isArray(policy.coreTools) && policy.coreTools.length > 0) return true;
  if ((policy.pluginTools?.length ?? 0) > 0) return true;
  return policy.harnessTier === 'workspace' || policy.harnessTier === 'host';
}

function policyHasGatewayToolSources(
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
): boolean {
  if (policy.web === true) return true;
  if ((policy.mcpServers?.length ?? 0) > 0 || (policy.mcpTools?.length ?? 0) > 0) return true;
  if (policy.coreTools === true) return true;
  if (Array.isArray(policy.coreTools) && policy.coreTools.length > 0) return true;
  if ((policy.pluginTools?.length ?? 0) > 0) return true;
  if (taskTools?.web === true) return true;
  if ((taskTools?.mcpServers?.length ?? 0) > 0) return true;
  if ((taskTools?.coreTools?.length ?? 0) > 0) return true;
  if ((taskTools?.pluginTools?.length ?? 0) > 0) return true;
  return false;
}

function tierRank(tier: ToolPolicy['harnessTier']): number {
  return HARNESS_TIER_RANK[tier ?? 'no_tools'];
}

function addIssue(
  issues: RouteValidationIssue[],
  path: string,
  code: RouteValidationCode,
  message: string,
): void {
  if (issues.length >= MAX_VALIDATION_ISSUES) return;
  issues.push({ path, code, message });
}

function failureResult(code: RouteValidationCode, message: string): RouteResolutionFailure {
  return {
    ok: false,
    code,
    error: createLlmErrorEnvelope({ code: code as LlmErrorCode, message, retryable: false }),
  };
}

function firstIssueFailure(issues: readonly RouteValidationIssue[]): RouteResolutionFailure {
  const issue = issues[0] as RouteValidationIssue;
  return failureResult(issue.code, issue.message);
}

function envViewFrom(env: RoutingEnvironment): RoutingEnvView {
  return {
    mcpServers: env.getMcpServers?.() ?? new Map<string, McpServerSnapshot>(),
    coreToolNames: env.getCoreToolNames?.(),
    pluginTools: env.getPluginTools?.(),
    webConfig: env.getWebConfig?.(),
  };
}

/** Collates route + fallback nodes in DFS order and enforces the fallback depth/count bounds. */
function collectRouteTree(
  root: Route,
  rootPath: string,
): { ok: true; tree: RouteTree } | { ok: false; message: string } {
  const entries: RouteTreeEntry[] = [];
  const seen = new Set<object>();
  let maxDepth = 0;
  const visit = (route: Route, path: string, depth: number): string | undefined => {
    if (depth > LLM_ROUTE_FALLBACK_MAX_DEPTH) {
      return `Route fallback chain exceeds depth ${LLM_ROUTE_FALLBACK_MAX_DEPTH}`;
    }
    if (entries.length > LLM_ROUTE_FALLBACK_MAX_COUNT) {
      return `Route fallback chain exceeds ${LLM_ROUTE_FALLBACK_MAX_COUNT} fallback routes`;
    }
    if (typeof route !== 'object' || route === null || Array.isArray(route)) {
      return 'Route entry must be an object';
    }
    if (seen.has(route)) return 'Route fallback chain contains a cycle';
    seen.add(route);
    maxDepth = Math.max(maxDepth, depth);
    entries.push({ route, path, depth });
    const fallback = route.fallback;
    if (fallback === undefined) return undefined;
    if (!Array.isArray(fallback)) return 'Route fallback must be an array';
    for (let index = 0; index < fallback.length; index += 1) {
      const child = fallback[index];
      const error = visit(child as Route, `${path}.fallback[${index}]`, depth + 1);
      if (error !== undefined) return error;
    }
    return undefined;
  };
  const error = visit(root, rootPath, 1);
  if (error !== undefined) return { ok: false, message: error };
  return { ok: true, tree: { entries, maxDepth, count: entries.length } };
}

function validateRouteStructure(route: Route, path: string, issues: RouteValidationIssue[]): void {
  if (typeof route.configId !== 'string' || route.configId.trim().length === 0) {
    addIssue(issues, `${path}.configId`, 'invalid_request', 'Route configId is required');
  } else if (route.configId.length > LLM_ID_MAX_LENGTH) {
    addIssue(issues, `${path}.configId`, 'invalid_request', 'Route configId is too long');
  }
  if (route.model !== undefined) {
    if (
      typeof route.model !== 'string' ||
      route.model.trim().length === 0 ||
      route.model.length > LLM_MODEL_ID_MAX_LENGTH
    ) {
      addIssue(issues, `${path}.model`, 'invalid_request', 'Route model is invalid');
    }
  }
  if (route.toolPolicy !== undefined && !isValidToolPolicyShape(route.toolPolicy)) {
    addIssue(issues, `${path}.toolPolicy`, 'invalid_request', 'Route tool policy is malformed');
  }
}

function validateMcpServerAvailability(
  serverId: string,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): McpServerSnapshot | undefined {
  const snapshot = env.mcpServers.get(serverId);
  if (snapshot === undefined) {
    addIssue(issues, path, 'no_compatible_provider', `MCP server ${serverId} is not configured`);
    return undefined;
  }
  if (snapshot.enabled !== true || snapshot.status === 'disabled') {
    addIssue(issues, path, 'no_compatible_provider', `MCP server ${serverId} is disabled`);
    return undefined;
  }
  return snapshot;
}

function validateWebAndNetworkPolicy(
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  path: string,
  issues: RouteValidationIssue[],
): void {
  if (policy.web === true) {
    if (!groups.enabled) {
      addIssue(issues, `${path}.web`, 'unauthorized', 'Tools are disabled in daemon settings');
    } else if (!groups.groups.web) {
      addIssue(issues, `${path}.web`, 'unauthorized', 'The web tool group is disabled');
    } else if (!consents.web) {
      addIssue(issues, `${path}.web`, 'unauthorized', 'Web tools require explicit web consent');
    } else if (gated.grants.web !== true) {
      addIssue(issues, `${path}.web`, 'unauthorized', 'Web tools are not granted on this route');
    }
  }
  if (policy.network === true) {
    if (!groups.enabled) {
      addIssue(issues, `${path}.network`, 'unauthorized', 'Tools are disabled in daemon settings');
    } else if (!consents.network) {
      addIssue(
        issues,
        `${path}.network`,
        'unauthorized',
        'Network access requires explicit network consent',
      );
    } else if (gated.grants.network !== true) {
      addIssue(
        issues,
        `${path}.network`,
        'unauthorized',
        'Network access is not granted on this route',
      );
    }
  }
}

function validateMcpServers(
  servers: readonly string[],
  gated: GatedGrants,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  for (const serverId of servers) {
    if (gated.grants.mcpServers?.[serverId] === undefined) {
      addIssue(
        issues,
        `${path}.mcpServers`,
        'unauthorized',
        `MCP server ${serverId} is not granted on this route`,
      );
      continue;
    }
    validateMcpServerAvailability(serverId, env, `${path}.mcpServers`, issues);
  }
}

function validateMcpToolRef(
  ref: { server: string; tool: string },
  serverSet: Set<string> | undefined,
  gated: GatedGrants,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  if (serverSet !== undefined && !serverSet.has(ref.server)) {
    addIssue(
      issues,
      `${path}.mcpTools`,
      'invalid_request',
      `MCP tool ${ref.server}/${ref.tool} references a server not enabled by the policy`,
    );
  }
  const grant = gated.grants.mcpServers?.[ref.server];
  if (grant === undefined) {
    addIssue(
      issues,
      `${path}.mcpTools`,
      'unauthorized',
      `MCP server ${ref.server} is not granted on this route`,
    );
    return;
  }
  if (!isMcpToolAllowed(grant, ref.tool)) {
    addIssue(
      issues,
      `${path}.mcpTools`,
      'unauthorized',
      `MCP tool ${ref.server}/${ref.tool} is not granted on this route`,
    );
    return;
  }
  const snapshot = validateMcpServerAvailability(ref.server, env, `${path}.mcpTools`, issues);
  if (snapshot === undefined) return;
  if (snapshot.filter?.deny?.includes(ref.tool)) {
    addIssue(
      issues,
      `${path}.mcpTools`,
      'unauthorized',
      `MCP tool ${ref.server}/${ref.tool} is denied by the server filter`,
    );
  }
  if (snapshot.filter?.allow !== undefined && !snapshot.filter.allow.includes(ref.tool)) {
    addIssue(
      issues,
      `${path}.mcpTools`,
      'unauthorized',
      `MCP tool ${ref.server}/${ref.tool} is not allowed by the server filter`,
    );
  }
  if (snapshot.tools.length > 0 && !snapshot.tools.some((tool) => tool.name === ref.tool)) {
    addIssue(
      issues,
      `${path}.mcpTools`,
      'no_compatible_provider',
      `MCP tool ${ref.server}/${ref.tool} is not in the server catalog`,
    );
  }
}

function validateMcpPolicy(
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  const servers = policy.mcpServers ?? [];
  const tools = policy.mcpTools ?? [];
  if (servers.length === 0 && tools.length === 0) return;
  if (!groups.enabled) {
    addIssue(issues, `${path}.mcpServers`, 'unauthorized', 'Tools are disabled in daemon settings');
    return;
  }
  if (!groups.groups.mcp) {
    addIssue(issues, `${path}.mcpServers`, 'unauthorized', 'The mcp tool group is disabled');
    return;
  }
  const serverSet = policy.mcpServers === undefined ? undefined : new Set(servers);
  validateMcpServers(servers, gated, env, path, issues);
  for (const ref of tools) {
    validateMcpToolRef(ref, serverSet, gated, env, path, issues);
  }
}

function validateCoreToolList(
  tools: readonly string[],
  gated: GatedGrants,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  if (tools.length > MAX_POLICY_CORE_TOOLS) {
    addIssue(issues, `${path}.coreTools`, 'invalid_request', 'Too many core tools in policy');
  }
  const known = env.coreToolNames === undefined ? undefined : new Set(env.coreToolNames);
  for (const tool of tools) {
    if (!isCoreToolAllowed(gated.grants, tool)) {
      addIssue(
        issues,
        `${path}.coreTools`,
        'unauthorized',
        `Core tool ${tool} is not granted on this route`,
      );
      continue;
    }
    if (known !== undefined && !known.has(tool)) {
      addIssue(
        issues,
        `${path}.coreTools`,
        'no_compatible_provider',
        `Core tool ${tool} is not registered`,
      );
    }
  }
}

function validateCoreGroup(
  groups: ToolGroupsSettings,
  path: string,
  issues: RouteValidationIssue[],
): boolean {
  if (!groups.enabled) {
    addIssue(issues, `${path}.coreTools`, 'unauthorized', 'Tools are disabled in daemon settings');
    return false;
  }
  if (!groups.groups.core) {
    addIssue(issues, `${path}.coreTools`, 'unauthorized', 'The core tool group is disabled');
    return false;
  }
  return true;
}

function validateCorePolicy(
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  if (policy.coreTools === undefined || policy.coreTools === false) return;
  if (policy.coreTools === true) {
    if (!validateCoreGroup(groups, path, issues)) return;
    if (gated.grants.coreTools !== true) {
      addIssue(
        issues,
        `${path}.coreTools`,
        'unauthorized',
        'All core tools are not granted on this route',
      );
    }
    return;
  }
  if (!Array.isArray(policy.coreTools) || policy.coreTools.length === 0) return;
  if (!validateCoreGroup(groups, path, issues)) return;
  validateCoreToolList(policy.coreTools, gated, env, path, issues);
}

function pluginEntryInMap(
  grants: ToolGrants,
  entry: string,
  pluginMap: ReadonlyMap<string, readonly string[]>,
): 'granted' | 'not_granted' | 'unknown' {
  if (pluginMap.has(entry)) {
    return grants.pluginTools?.[entry]?.enabled === true ? 'granted' : 'not_granted';
  }
  let matched = false;
  for (const [pluginId, names] of pluginMap) {
    if (!names.includes(entry)) continue;
    matched = true;
    if (isPluginToolAllowed(grants, pluginId, entry)) return 'granted';
  }
  return matched ? 'not_granted' : 'unknown';
}

function pluginEntryAllowedWithoutCatalog(grants: ToolGrants, entry: string): boolean {
  if (grants.pluginTools?.[entry]?.enabled === true) return true;
  for (const [pluginId, grant] of Object.entries(grants.pluginTools ?? {})) {
    if (isPluginToolAllowed({ pluginTools: { [pluginId]: grant } }, pluginId, entry)) return true;
  }
  return false;
}

function pluginEntryAllowedByGrant(
  grants: ToolGrants,
  entry: string,
  env: RoutingEnvView,
): 'granted' | 'not_granted' | 'unknown' {
  if (env.pluginTools !== undefined) return pluginEntryInMap(grants, entry, env.pluginTools);
  return pluginEntryAllowedWithoutCatalog(grants, entry) ? 'granted' : 'not_granted';
}

function validatePluginPolicy(
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  const entries = policy.pluginTools;
  if (entries === undefined || entries.length === 0) return;
  if (!groups.enabled) {
    addIssue(
      issues,
      `${path}.pluginTools`,
      'unauthorized',
      'Tools are disabled in daemon settings',
    );
    return;
  }
  if (!groups.groups.plugin) {
    addIssue(issues, `${path}.pluginTools`, 'unauthorized', 'The plugin tool group is disabled');
    return;
  }
  for (const entry of entries) {
    const state = pluginEntryAllowedByGrant(gated.grants, entry, env);
    if (state === 'not_granted') {
      addIssue(
        issues,
        `${path}.pluginTools`,
        'unauthorized',
        `Plugin tool ${entry} is not granted on this route`,
      );
    } else if (state === 'unknown') {
      addIssue(
        issues,
        `${path}.pluginTools`,
        'no_compatible_provider',
        `Plugin tool ${entry} is not registered`,
      );
    }
  }
}

function validateHarnessPolicy(
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  path: string,
  issues: RouteValidationIssue[],
): void {
  const tier = policy.harnessTier;
  if (tier === undefined || tier === 'no_tools') return;
  if (!groups.enabled) {
    addIssue(
      issues,
      `${path}.harnessTier`,
      'unauthorized',
      'Tools are disabled in daemon settings',
    );
    return;
  }
  if (tier === 'host' && !consents.host) {
    addIssue(
      issues,
      `${path}.harnessTier`,
      'unauthorized',
      'Host harness access requires explicit host consent',
    );
    return;
  }
  const granted = gated.grants.harnessTier ?? 'no_tools';
  if (HARNESS_TIER_RANK[tier] > HARNESS_TIER_RANK[granted]) {
    const hostDenial = gated.denials.find((denial) => denial.reason === 'host_consent');
    if (tier === 'host' && hostDenial !== undefined) {
      addIssue(issues, `${path}.harnessTier`, 'unauthorized', hostDenial.message);
    } else {
      addIssue(
        issues,
        `${path}.harnessTier`,
        'unauthorized',
        `Harness tier ${tier} is not granted on this route`,
      );
    }
  }
}

function corePolicyAllowsName(
  name: string,
  policy: ToolPolicy,
  gated: GatedGrants,
  env: RoutingEnvView,
): boolean {
  const policyAllows =
    policy.coreTools === true ||
    (Array.isArray(policy.coreTools) && policy.coreTools.includes(name));
  if (!policyAllows) return false;
  const known = env.coreToolNames;
  if (known !== undefined && !known.includes(name)) return false;
  return isCoreToolAllowed(gated.grants, name);
}

function pluginPolicyAllowsName(
  name: string,
  policy: ToolPolicy,
  gated: GatedGrants,
  env: RoutingEnvView,
): boolean {
  if (policy.pluginTools?.includes(name) === true) {
    if (pluginEntryAllowedByGrant(gated.grants, name, env) === 'granted') return true;
  }
  if (env.pluginTools === undefined) return false;
  for (const [pluginId, names] of env.pluginTools) {
    if (!names.includes(name)) continue;
    const policyAllows =
      policy.pluginTools?.includes(pluginId) === true ||
      policy.pluginTools?.includes(name) === true;
    if (policyAllows && isPluginToolAllowed(gated.grants, pluginId, name)) return true;
  }
  return false;
}

function mcpServerAllowsPlainTool(
  name: string,
  policy: ToolPolicy,
  gated: GatedGrants,
  serverId: string,
  snapshot: McpServerSnapshot,
): boolean {
  const allowedByServer = (policy.mcpServers ?? []).includes(serverId);
  const allowedByTool = policy.mcpTools?.some(
    (ref) => ref.server === serverId && ref.tool === name,
  );
  if (allowedByTool === true) {
    const grant = gated.grants.mcpServers?.[serverId];
    return grant !== undefined && isMcpToolAllowed(grant, name);
  }
  if (!allowedByServer || policy.mcpTools !== undefined) return false;
  const grant = gated.grants.mcpServers?.[serverId];
  if (grant === undefined || !isMcpToolAllowed(grant, name)) return false;
  if (snapshot.filter?.deny?.includes(name)) return false;
  if (snapshot.filter?.allow !== undefined && !snapshot.filter.allow.includes(name)) return false;
  if (snapshot.tools.length > 0 && !snapshot.tools.some((tool) => tool.name === name)) return false;
  return true;
}

function plainToolAllowedOnPolicy(
  name: string,
  policy: ToolPolicy,
  gated: GatedGrants,
  env: RoutingEnvView,
): boolean {
  if (WEB_TOOL_NAMES.includes(name as (typeof WEB_TOOL_NAMES)[number]) && policy.web === true) {
    return gated.grants.web === true;
  }
  if (corePolicyAllowsName(name, policy, gated, env)) return true;
  if (pluginPolicyAllowsName(name, policy, gated, env)) return true;
  for (const [serverId, snapshot] of env.mcpServers) {
    if (mcpServerAllowsPlainTool(name, policy, gated, serverId, snapshot)) return true;
  }
  if (policy.harnessTier === 'workspace' || policy.harnessTier === 'host') return true;
  if (policy.pluginTools !== undefined && env.pluginTools === undefined) {
    return pluginEntryAllowedByGrant(gated.grants, name, env) === 'granted';
  }
  return false;
}

function validatePreapprovedMcpRef(
  ref: ToolRef & { kind: 'mcp' },
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  if (!groups.enabled || !groups.groups.mcp) {
    addIssue(
      issues,
      `${path}.preapproved`,
      'unauthorized',
      'MCP preapprovals require tools and the mcp group enabled',
    );
    return;
  }
  if (policy.mcpServers !== undefined && !policy.mcpServers.includes(ref.server)) {
    addIssue(
      issues,
      `${path}.preapproved`,
      'unauthorized',
      `MCP preapproval ${ref.server}/${ref.tool} references a server not enabled by the policy`,
    );
  }
  const grant = gated.grants.mcpServers?.[ref.server];
  if (grant === undefined || !isMcpToolAllowed(grant, ref.tool)) {
    addIssue(
      issues,
      `${path}.preapproved`,
      'unauthorized',
      `MCP preapproval ${ref.server}/${ref.tool} is not granted on this route`,
    );
    return;
  }
  const snapshot = validateMcpServerAvailability(ref.server, env, `${path}.preapproved`, issues);
  if (snapshot === undefined) return;
  if (snapshot.filter?.deny?.includes(ref.tool)) {
    addIssue(
      issues,
      `${path}.preapproved`,
      'unauthorized',
      `MCP preapproval ${ref.server}/${ref.tool} is denied by the server filter`,
    );
  }
  if (snapshot.tools.length > 0 && !snapshot.tools.some((tool) => tool.name === ref.tool)) {
    addIssue(
      issues,
      `${path}.preapproved`,
      'no_compatible_provider',
      `MCP preapproval ${ref.server}/${ref.tool} is not in the server catalog`,
    );
  }
}

function validatePreapprovedRefs(
  policy: ToolPolicy,
  gated: GatedGrants,
  groups: ToolGroupsSettings,
  env: RoutingEnvView,
  path: string,
  issues: RouteValidationIssue[],
): void {
  for (const ref of policy.preapproved) {
    if (ref.kind === 'mcp') {
      validatePreapprovedMcpRef(ref, policy, gated, groups, env, path, issues);
    } else if (!plainToolAllowedOnPolicy(ref.name, policy, gated, env)) {
      addIssue(
        issues,
        `${path}.preapproved`,
        'unauthorized',
        `Preapproved tool ${ref.name} is not granted or offered by the policy`,
      );
    }
  }
}

/** Validates the route's tool policy sources against groups, consents, route grants and catalogs. */
function validatePolicySources(
  policy: ToolPolicy,
  routeGrants: ToolGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  env: RoutingEnvView,
  path: string,
): RouteValidationIssue[] {
  const issues: RouteValidationIssue[] = [];
  const gated = gateToolGrants(routeGrants, groups, consents);
  validateWebAndNetworkPolicy(policy, gated, groups, consents, path, issues);
  validateMcpPolicy(policy, gated, groups, env, path, issues);
  validateCorePolicy(policy, gated, groups, env, path, issues);
  validatePluginPolicy(policy, gated, groups, env, path, issues);
  validateHarnessPolicy(policy, gated, groups, consents, path, issues);
  validatePreapprovedRefs(policy, gated, groups, env, path, issues);
  if (
    policy.web === true &&
    env.webConfig?.allowPrivateNetwork === true &&
    !consents.privateNetwork
  ) {
    addIssue(
      issues,
      `${path}.web`,
      'unauthorized',
      'Private network web access requires explicit private-network consent',
    );
  }
  const deniedNonSpecific = gated.denials.filter(
    (denial) =>
      denial.reason === 'tools_disabled' &&
      (policyRequestsTools(policy) || (policy.preapproved?.length ?? 0) > 0),
  );
  for (const denial of deniedNonSpecific) {
    if (!issues.some((issue) => issue.message === denial.message)) {
      addIssue(issues, path, 'unauthorized', denial.message);
    }
  }
  return issues;
}

function intersectMcpServers(
  route: ToolPolicy,
  task: ToolPolicy,
): { ok: true; list: string[] | undefined } | PolicyIntersectionFailure {
  if (task.mcpServers === undefined) return { ok: true, list: route.mcpServers };
  if (task.mcpServers.length === 0) return { ok: true, list: undefined };
  const routeServers = new Set<string>([
    ...(route.mcpServers ?? []),
    ...(route.mcpTools?.map((ref) => ref.server) ?? []),
  ]);
  for (const server of task.mcpServers) {
    if (!routeServers.has(server)) {
      return {
        ok: false,
        code: 'unauthorized',
        message: `Task tool policy requests MCP server ${server} not allowed by the route`,
      };
    }
  }
  return { ok: true, list: [...task.mcpServers] };
}

function intersectMcpTools(
  route: ToolPolicy,
  task: ToolPolicy,
): { ok: true; list: ToolPolicy['mcpTools'] } | PolicyIntersectionFailure {
  if (task.mcpTools === undefined) return { ok: true, list: route.mcpTools };
  if (task.mcpTools.length === 0) return { ok: true, list: [] };
  for (const ref of task.mcpTools) {
    const routeToolAllowed =
      route.mcpTools !== undefined
        ? route.mcpTools.some((entry) => entry.server === ref.server && entry.tool === ref.tool)
        : route.mcpServers !== undefined && route.mcpServers.includes(ref.server);
    if (!routeToolAllowed) {
      return {
        ok: false,
        code: 'unauthorized',
        message: `Task tool policy requests MCP tool ${ref.server}/${ref.tool} not allowed by the route`,
      };
    }
  }
  return { ok: true, list: task.mcpTools.map((ref) => ({ server: ref.server, tool: ref.tool })) };
}

function narrowCoreList(
  routeCore: ToolPolicy['coreTools'],
  taskList: readonly string[],
): { ok: true; value: ToolPolicy['coreTools'] } | PolicyIntersectionFailure {
  if (taskList.length === 0) return { ok: true, value: undefined };
  if (routeCore === undefined || routeCore === false) {
    return {
      ok: false,
      code: 'unauthorized',
      message: 'Task tool policy requests core tools not allowed by the route',
    };
  }
  if (routeCore !== true) {
    if (!Array.isArray(routeCore)) {
      return {
        ok: false,
        code: 'unauthorized',
        message: 'Task tool policy requests core tools not allowed by the route',
      };
    }
    const denied = taskList.find((tool) => !routeCore.includes(tool));
    if (denied !== undefined) {
      return {
        ok: false,
        code: 'unauthorized',
        message: `Task tool policy requests core tool ${denied} not allowed by the route`,
      };
    }
  }
  return { ok: true, value: [...taskList] };
}

function intersectCoreTools(
  route: ToolPolicy,
  task: ToolPolicy,
): { ok: true; value: ToolPolicy['coreTools'] } | PolicyIntersectionFailure {
  if (task.coreTools === undefined) return { ok: true, value: route.coreTools };
  if (task.coreTools === false) return { ok: true, value: undefined };
  if (task.coreTools === true) {
    if (route.coreTools === true) return { ok: true, value: true };
    if (Array.isArray(route.coreTools) && route.coreTools.length > 0) {
      return { ok: true, value: [...route.coreTools] };
    }
    return {
      ok: false,
      code: 'unauthorized',
      message: 'Task tool policy requests all core tools but the route grants none',
    };
  }
  if (!Array.isArray(task.coreTools)) {
    return {
      ok: false,
      code: 'invalid_request',
      message: 'Task core tool list is malformed',
    };
  }
  return narrowCoreList(route.coreTools, task.coreTools);
}

function intersectPluginTools(
  route: ToolPolicy,
  task: ToolPolicy,
): { ok: true; value: ToolPolicy['pluginTools'] } | PolicyIntersectionFailure {
  if (task.pluginTools === undefined) return { ok: true, value: route.pluginTools };
  if (task.pluginTools.length === 0) return { ok: true, value: undefined };
  const routeList = route.pluginTools;
  if (routeList === undefined) {
    return {
      ok: false,
      code: 'unauthorized',
      message: 'Task tool policy requests plugin tools not allowed by the route',
    };
  }
  for (const entry of task.pluginTools) {
    if (!routeList.includes(entry)) {
      return {
        ok: false,
        code: 'unauthorized',
        message: `Task tool policy requests plugin tool ${entry} not allowed by the route`,
      };
    }
  }
  return { ok: true, value: [...task.pluginTools] };
}

function intersectHarnessTier(
  route: ToolPolicy,
  task: ToolPolicy,
): { ok: true; value: ToolPolicy['harnessTier'] } | PolicyIntersectionFailure {
  if (task.harnessTier === undefined) return { ok: true, value: route.harnessTier };
  if (tierRank(task.harnessTier) > tierRank(route.harnessTier)) {
    return {
      ok: false,
      code: 'unauthorized',
      message: `Task tool policy requests harness tier ${task.harnessTier} not allowed by the route`,
    };
  }
  return { ok: true, value: task.harnessTier === 'no_tools' ? 'no_tools' : task.harnessTier };
}

function intersectPreapproved(
  route: ToolPolicy,
  task: ToolPolicy,
): { ok: true; list: ToolRef[] } | PolicyIntersectionFailure {
  const routeKeys = new Set(route.preapproved.map(toolRefKey));
  for (const ref of task.preapproved) {
    if (!routeKeys.has(toolRefKey(ref))) {
      return {
        ok: false,
        code: 'unauthorized',
        message: `Task preapproval for ${toolRefLabel(ref)} is not allowed by the route policy`,
      };
    }
  }
  return { ok: true, list: task.preapproved.map(cloneToolRef) };
}

function mergeSourceFlag(
  routeFlag: boolean | undefined,
  taskFlag: boolean | undefined,
  message: string,
): { ok: true; value: boolean } | PolicyIntersectionFailure {
  if (taskFlag === true && routeFlag !== true) {
    return { ok: false, code: 'unauthorized', message };
  }
  return { ok: true, value: routeFlag === true && taskFlag !== false };
}

function mergeSourceFlags(
  route: ToolPolicy,
  task: ToolPolicy,
  effective: ToolPolicy,
): PolicyIntersectionFailure | undefined {
  const web = mergeSourceFlag(
    route.web,
    task.web,
    'Task tool policy requests web tools not allowed by the route',
  );
  if (!web.ok) return web;
  if (web.value) effective.web = true;
  const network = mergeSourceFlag(
    route.network,
    task.network,
    'Task tool policy requests network access not allowed by the route',
  );
  if (!network.ok) return network;
  if (network.value) effective.network = true;
  return undefined;
}

function mergeMcpPolicies(
  route: ToolPolicy,
  task: ToolPolicy,
  effective: ToolPolicy,
): PolicyIntersectionFailure | undefined {
  const servers = intersectMcpServers(route, task);
  if (!servers.ok) return servers;
  if (servers.list !== undefined) effective.mcpServers = servers.list;
  const tools = intersectMcpTools(route, task);
  if (!tools.ok) return tools;
  if (tools.list !== undefined) effective.mcpTools = tools.list;
  return undefined;
}

function mergeCoreAndPlugin(
  route: ToolPolicy,
  task: ToolPolicy,
  effective: ToolPolicy,
): PolicyIntersectionFailure | undefined {
  const core = intersectCoreTools(route, task);
  if (!core.ok) return core;
  if (core.value !== undefined) effective.coreTools = core.value;
  const plugins = intersectPluginTools(route, task);
  if (!plugins.ok) return plugins;
  if (plugins.value !== undefined) effective.pluginTools = plugins.value;
  const harness = intersectHarnessTier(route, task);
  if (!harness.ok) return harness;
  if (harness.value !== undefined) effective.harnessTier = harness.value;
  return undefined;
}

function mergePermissionPolicy(
  route: ToolPolicy,
  task: ToolPolicy,
  effective: ToolPolicy,
): PolicyIntersectionFailure | undefined {
  const preapproved = intersectPreapproved(route, task);
  if (!preapproved.ok) return preapproved;
  effective.preapproved = preapproved.list;
  if (route.unmatched === 'deny' && task.unmatched === 'ask') {
    return {
      ok: false,
      code: 'unauthorized',
      message: 'Task tool policy cannot widen unmatched handling from deny to ask',
    };
  }
  effective.unmatched = route.unmatched === 'deny' ? 'deny' : task.unmatched;
  const taskMessage = task.denyMessage?.trim();
  if (taskMessage !== undefined && taskMessage.length > 0) {
    effective.denyMessage = task.denyMessage;
    return undefined;
  }
  const routeMessage = route.denyMessage?.trim();
  if (routeMessage !== undefined && routeMessage.length > 0) {
    effective.denyMessage = route.denyMessage;
  }
  return undefined;
}

/** Intersects route and task tool policies; a task policy can only narrow the route policy. */
export function intersectToolPolicies(
  routePolicy: ToolPolicy,
  taskPolicy: ToolPolicy,
): PolicyIntersectionSuccess | PolicyIntersectionFailure {
  if (!isValidToolPolicyShape(routePolicy) || !isValidToolPolicyShape(taskPolicy)) {
    return { ok: false, code: 'invalid_request', message: 'Tool policy is malformed' };
  }
  const effective: ToolPolicy = { preapproved: [], unmatched: 'deny' };
  const flagsFailure = mergeSourceFlags(routePolicy, taskPolicy, effective);
  if (flagsFailure !== undefined) return flagsFailure;
  const mcpFailure = mergeMcpPolicies(routePolicy, taskPolicy, effective);
  if (mcpFailure !== undefined) return mcpFailure;
  const sourceFailure = mergeCoreAndPlugin(routePolicy, taskPolicy, effective);
  if (sourceFailure !== undefined) return sourceFailure;
  const permissionFailure = mergePermissionPolicy(routePolicy, taskPolicy, effective);
  if (permissionFailure !== undefined) return permissionFailure;
  return { ok: true, policy: effective };
}

interface TaskToolValidationContext {
  policy: ToolPolicy;
  gatedRoute: ToolGrants;
  gatedTask: ToolGrants;
  env: RoutingEnvView;
  issues: RouteValidationIssue[];
}

function sourceGrantedForTask(
  policyValue: boolean | undefined,
  routeValue: boolean | undefined,
  taskValue: boolean | undefined,
): boolean {
  return policyValue === true && routeValue === true && taskValue === true;
}

function validateTaskWebNetwork(
  taskTools: TaskToolRequirements,
  ctx: TaskToolValidationContext,
): void {
  if (
    taskTools.web === true &&
    !sourceGrantedForTask(ctx.policy.web, ctx.gatedRoute.web, ctx.gatedTask.web)
  ) {
    addIssue(ctx.issues, 'tools.web', 'unauthorized', 'Web tools are not granted for this task');
  }
  if (
    taskTools.network === true &&
    !sourceGrantedForTask(ctx.policy.network, ctx.gatedRoute.network, ctx.gatedTask.network)
  ) {
    addIssue(
      ctx.issues,
      'tools.network',
      'unauthorized',
      'Network access is not granted for this task',
    );
  }
}

function validateTaskMcpServer(
  server: string,
  policyServers: Set<string>,
  ctx: TaskToolValidationContext,
): void {
  if (!policyServers.has(server)) {
    addIssue(
      ctx.issues,
      'tools.mcpServers',
      'unauthorized',
      `Task requires MCP server ${server} not allowed by the route policy`,
    );
    return;
  }
  if (
    ctx.gatedRoute.mcpServers?.[server] === undefined ||
    ctx.gatedTask.mcpServers?.[server] === undefined
  ) {
    addIssue(
      ctx.issues,
      'tools.mcpServers',
      'unauthorized',
      `Task requires MCP server ${server} that is not granted`,
    );
    return;
  }
  validateMcpServerAvailability(server, ctx.env, 'tools.mcpServers', ctx.issues);
}

function validateTaskMcp(taskTools: TaskToolRequirements, ctx: TaskToolValidationContext): void {
  if (taskTools.mcpServers === undefined) return;
  const policyServers = new Set<string>([
    ...(ctx.policy.mcpServers ?? []),
    ...(ctx.policy.mcpTools?.map((ref) => ref.server) ?? []),
  ]);
  for (const server of taskTools.mcpServers) {
    validateTaskMcpServer(server, policyServers, ctx);
  }
}

function validateTaskCoreTool(
  tool: string,
  known: Set<string> | undefined,
  ctx: TaskToolValidationContext,
): void {
  const policyAllows =
    ctx.policy.coreTools === true ||
    (Array.isArray(ctx.policy.coreTools) && ctx.policy.coreTools.includes(tool));
  if (!policyAllows) {
    addIssue(
      ctx.issues,
      'tools.coreTools',
      'unauthorized',
      `Task requires core tool ${tool} not allowed by the route policy`,
    );
    return;
  }
  if (!isCoreToolAllowed(ctx.gatedRoute, tool) || !isCoreToolAllowed(ctx.gatedTask, tool)) {
    addIssue(
      ctx.issues,
      'tools.coreTools',
      'unauthorized',
      `Task requires core tool ${tool} that is not granted`,
    );
    return;
  }
  if (known !== undefined && !known.has(tool)) {
    addIssue(
      ctx.issues,
      'tools.coreTools',
      'no_compatible_provider',
      `Task requires unregistered core tool ${tool}`,
    );
  }
}

function validateTaskCore(taskTools: TaskToolRequirements, ctx: TaskToolValidationContext): void {
  if (taskTools.coreTools === undefined) return;
  const known = ctx.env.coreToolNames === undefined ? undefined : new Set(ctx.env.coreToolNames);
  for (const tool of taskTools.coreTools) {
    validateTaskCoreTool(tool, known, ctx);
  }
}

function pluginPolicyAllowsTaskEntry(
  policy: ToolPolicy,
  entry: string,
  env: RoutingEnvView,
): boolean {
  if (policy.pluginTools?.includes(entry) === true) return true;
  if (env.pluginTools === undefined) return false;
  for (const [pluginId, names] of env.pluginTools) {
    if (!names.includes(entry)) continue;
    if (policy.pluginTools?.includes(pluginId) === true) return true;
  }
  return false;
}

function validateTaskPluginEntry(entry: string, ctx: TaskToolValidationContext): void {
  if (!pluginPolicyAllowsTaskEntry(ctx.policy, entry, ctx.env)) {
    addIssue(
      ctx.issues,
      'tools.pluginTools',
      'unauthorized',
      `Task requires plugin tool ${entry} not allowed by the route policy`,
    );
    return;
  }
  const routeState = pluginEntryAllowedByGrant(ctx.gatedRoute, entry, ctx.env);
  const taskState = pluginEntryAllowedByGrant(ctx.gatedTask, entry, ctx.env);
  if (routeState === 'not_granted' || taskState === 'not_granted') {
    addIssue(
      ctx.issues,
      'tools.pluginTools',
      'unauthorized',
      `Task requires plugin tool ${entry} that is not granted`,
    );
    return;
  }
  if (routeState === 'unknown' || taskState === 'unknown') {
    addIssue(
      ctx.issues,
      'tools.pluginTools',
      'no_compatible_provider',
      `Task requires unregistered plugin tool ${entry}`,
    );
  }
}

function validateTaskPlugins(
  taskTools: TaskToolRequirements,
  ctx: TaskToolValidationContext,
): void {
  if (taskTools.pluginTools === undefined) return;
  for (const entry of taskTools.pluginTools) {
    validateTaskPluginEntry(entry, ctx);
  }
}

function validateTaskHarnessTier(
  taskTools: TaskToolRequirements,
  ctx: TaskToolValidationContext,
): void {
  const tier = taskTools.harnessTier;
  if (tier === undefined || tier === 'no_tools') return;
  if (tierRank(tier) > tierRank(ctx.policy.harnessTier)) {
    addIssue(
      ctx.issues,
      'tools.harnessTier',
      'unauthorized',
      `Task harness tier ${tier} is not allowed by the route policy`,
    );
    return;
  }
  if (HARNESS_TIER_RANK[tier] > HARNESS_TIER_RANK[ctx.gatedRoute.harnessTier ?? 'no_tools']) {
    addIssue(
      ctx.issues,
      'tools.harnessTier',
      'unauthorized',
      `Task harness tier ${tier} is not granted`,
    );
    return;
  }
  if (HARNESS_TIER_RANK[tier] > HARNESS_TIER_RANK[ctx.gatedTask.harnessTier ?? 'no_tools']) {
    addIssue(
      ctx.issues,
      'tools.harnessTier',
      'unauthorized',
      `Task harness tier ${tier} is not granted for this task`,
    );
  }
}

function validateTaskTools(
  taskTools: TaskToolRequirements | undefined,
  policy: ToolPolicy,
  routeGrants: ToolGrants,
  taskGrants: ToolGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  env: RoutingEnvView,
): RouteValidationIssue[] {
  if (taskTools === undefined) return [];
  const ctx: TaskToolValidationContext = {
    policy,
    gatedRoute: gateToolGrants(routeGrants, groups, consents).grants,
    gatedTask: gateToolGrants(taskGrants, groups, consents).grants,
    env,
    issues: [],
  };
  validateTaskWebNetwork(taskTools, ctx);
  validateTaskMcp(taskTools, ctx);
  validateTaskCore(taskTools, ctx);
  validateTaskPlugins(taskTools, ctx);
  validateTaskHarnessTier(taskTools, ctx);
  return ctx.issues;
}

interface CapabilityFlagCheck {
  required: boolean | undefined;
  supported: boolean;
  label: string;
}

function checkCapabilityFlags(
  capabilities: ProviderConfigSnapshot['capabilities'],
  requirements: TaskCapabilityRequirements,
  path: string,
): RouteResolutionFailure | undefined {
  const checks: CapabilityFlagCheck[] = [
    {
      required: requirements.structuredOutput,
      supported: capabilities.structuredOutput,
      label: 'structured output',
    },
    { required: requirements.vision, supported: capabilities.vision, label: 'vision' },
    {
      required: requirements.toolCalling,
      supported: capabilities.toolCalling,
      label: 'tool calling',
    },
    {
      required: requirements.harnessTools,
      supported: capabilities.harnessTools,
      label: 'harness tools',
    },
    {
      required: requirements.coreMcpTools,
      supported: capabilities.coreMcpTools,
      label: 'internal MCP tools',
    },
    {
      required: requirements.costReporting,
      supported: capabilities.costReporting,
      label: 'usage cost reporting',
    },
  ];
  for (const check of checks) {
    if (check.required === true && !check.supported) {
      return failureResult('no_compatible_provider', `${path} does not support ${check.label}`);
    }
  }
  return undefined;
}

function checkWebCapability(
  capabilities: ProviderConfigSnapshot['capabilities'],
  requirements: TaskCapabilityRequirements,
  path: string,
): RouteResolutionFailure | undefined {
  if (requirements.webTools !== true) return undefined;
  const webCapable = capabilities.webTools === true || capabilities.toolCategories.includes('web');
  if (webCapable) return undefined;
  return failureResult('no_compatible_provider', `${path} does not advertise web tool support`);
}

function checkToolCategories(
  capabilities: ProviderConfigSnapshot['capabilities'],
  requirements: TaskCapabilityRequirements,
  taskTools: TaskToolRequirements | undefined,
  path: string,
): RouteResolutionFailure | undefined {
  const categories = new Set<ToolCategory>([
    ...(requirements.toolCategories ?? []),
    ...(taskTools?.categories ?? []),
  ]);
  for (const category of categories) {
    if (!capabilities.toolCategories.includes(category)) {
      return failureResult(
        'no_compatible_provider',
        `${path} does not support tool category ${category}`,
      );
    }
  }
  return undefined;
}

function checkProviderCapabilityRequirements(
  provider: ProviderConfigSnapshot,
  requirements: TaskCapabilityRequirements,
  taskTools: TaskToolRequirements | undefined,
): RouteResolutionFailure | undefined {
  const capabilities = provider.capabilities;
  const path = `provider ${provider.id}`;
  return (
    checkCapabilityFlags(capabilities, requirements, path) ??
    checkWebCapability(capabilities, requirements, path) ??
    checkToolCategories(capabilities, requirements, taskTools, path)
  );
}

function checkHarnessTierAdvertisement(
  provider: ProviderConfigSnapshot,
  tier: ToolPolicy['harnessTier'] | undefined,
): RouteResolutionFailure | undefined {
  if (tier === undefined || tier === 'no_tools') return undefined;
  const capabilities = provider.capabilities;
  if (capabilities.harnessTools && capabilities.permissionTiers.includes(tier)) return undefined;
  return failureResult(
    'no_compatible_provider',
    `Provider ${provider.id} does not advertise harness tier ${tier}`,
  );
}

function checkDisabledRequiredTools(
  provider: ProviderConfigSnapshot,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
  requirements: TaskCapabilityRequirements,
): RouteResolutionFailure | undefined {
  const disabled = new Set(provider.tools.disabledTools ?? []);
  const requiredNames = [
    ...(taskTools?.coreTools ?? []),
    ...(taskTools?.pluginTools ?? []),
    ...(policy.mcpTools?.map((ref) => ref.tool) ?? []),
  ];
  const blocked = requiredNames.find((name) => disabled.has(name));
  if (blocked !== undefined) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} disables required tool ${blocked}`,
    );
  }
  const webRequested =
    policy.web === true || taskTools?.web === true || requirements.webTools === true;
  if (webRequested && disabled.has('web_search') && disabled.has('web_read')) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} disables all web tools`,
    );
  }
  return undefined;
}

function checkProviderToolExecution(
  provider: ProviderConfigSnapshot,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
  requirements: TaskCapabilityRequirements,
): RouteResolutionFailure | undefined {
  const capabilities = provider.capabilities;
  const effectiveTier = policy.harnessTier ?? 'no_tools';
  const requestedTier = taskTools?.harnessTier ?? effectiveTier;
  const toolsRequired = policyRequestsTools(policy) || requestedRequiresTools(taskTools);
  if (toolsRequired && provider.tools.enabled !== true) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} tool policy disables tools`,
    );
  }
  const effectiveFailure = checkHarnessTierAdvertisement(provider, effectiveTier);
  if (effectiveFailure !== undefined) return effectiveFailure;
  const requestedFailure = checkHarnessTierAdvertisement(provider, requestedTier);
  if (requestedFailure !== undefined) return requestedFailure;
  const disabledFailure = checkDisabledRequiredTools(provider, policy, taskTools, requirements);
  if (disabledFailure !== undefined) return disabledFailure;
  const gatewayTools = policyHasGatewayToolSources(policy, taskTools);
  const harnessPath =
    capabilities.harnessTools === true &&
    effectiveTier !== 'no_tools' &&
    capabilities.coreMcpTools === true;
  if (gatewayTools && !harnessPath && !capabilities.toolCalling) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} cannot execute the granted tool sources`,
    );
  }
  if (requirements.toolCalling === true && !capabilities.toolCalling) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} does not support tool calling`,
    );
  }
  return undefined;
}

function modelSatisfies(
  provider: ProviderConfigSnapshot,
  model: CatalogModel,
  requirements: TaskCapabilityRequirements,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
): boolean {
  const capabilities = provider.capabilities;
  const effectiveTier = policy.harnessTier ?? 'no_tools';
  const gatewayTools = policyHasGatewayToolSources(policy, taskTools);
  const harnessPath =
    capabilities.harnessTools === true &&
    effectiveTier !== 'no_tools' &&
    capabilities.coreMcpTools === true;
  const needsModelToolCalling = requirements.toolCalling === true || (gatewayTools && !harnessPath);
  if (needsModelToolCalling) {
    if (!capabilities.toolCalling || !model.supportsTools) return false;
  }
  if (requirements.structuredOutput === true && model.supportsStructuredOutput === false) {
    return false;
  }
  if (requirements.vision === true && model.supportsVision === false) return false;
  if (requirements.minContextTokens !== undefined) {
    if (model.contextWindow === undefined || model.contextWindow < requirements.minContextTokens) {
      return false;
    }
  }
  return true;
}

function selectCandidateModels(
  provider: ProviderConfigSnapshot,
  routeModel: string | undefined,
): { ok: true; models: CatalogModel[] } | RouteResolutionFailure {
  if (routeModel !== undefined && provider.models?.hidden.includes(routeModel) === true) {
    return failureResult(
      'no_compatible_provider',
      `Model ${routeModel} is hidden for provider ${provider.id}`,
    );
  }
  const models = provider.catalog?.models ?? [];
  if (routeModel === undefined) {
    if (models.length === 0) {
      return failureResult(
        'no_compatible_provider',
        `Provider ${provider.id} has no discovered models; specify a route model`,
      );
    }
    return { ok: true, models: [...models] };
  }
  if (models.length === 0) {
    return {
      ok: true,
      models: [
        { id: routeModel, label: routeModel, supportsTools: provider.capabilities.toolCalling },
      ],
    };
  }
  const found = models.find((model) => model.id === routeModel);
  if (found === undefined) {
    return failureResult(
      'no_compatible_provider',
      `Model ${routeModel} is not available for provider ${provider.id}`,
    );
  }
  return { ok: true, models: [found] };
}

function selectCompatibleModel(
  provider: ProviderConfigSnapshot,
  routeModel: string | undefined,
  requirements: TaskCapabilityRequirements,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
): { ok: true; model: CatalogModel } | RouteResolutionFailure {
  const capabilityFailure = checkProviderCapabilityRequirements(provider, requirements, taskTools);
  if (capabilityFailure !== undefined) return capabilityFailure;
  const executionFailure = checkProviderToolExecution(provider, policy, taskTools, requirements);
  if (executionFailure !== undefined) return executionFailure;
  const candidateResult = selectCandidateModels(provider, routeModel);
  if (!candidateResult.ok) return candidateResult;
  for (const model of candidateResult.models) {
    if (modelSatisfies(provider, model, requirements, policy, taskTools)) {
      return { ok: true, model };
    }
  }
  return failureResult(
    'no_compatible_provider',
    `No model from provider ${provider.id} satisfies the required capabilities`,
  );
}

function filterDisabledRefs(preapproved: ToolRef[], disabled: ReadonlySet<string>): ToolRef[] {
  return preapproved.filter((ref) => {
    if (ref.kind === 'mcp') {
      return !disabled.has(ref.tool) && !disabled.has(`${ref.server}/${ref.tool}`);
    }
    return !disabled.has(ref.name);
  });
}

function filterNamedTools(
  names: readonly string[],
  disabled: ReadonlySet<string>,
): string[] | undefined {
  const filtered = names.filter((name) => !disabled.has(name));
  return filtered.length === 0 ? undefined : filtered;
}

function applyDisabledCoreTools(
  next: ToolPolicy,
  disabled: ReadonlySet<string>,
  env: RoutingEnvView,
): void {
  if (Array.isArray(next.coreTools)) {
    const filtered = filterNamedTools(next.coreTools, disabled);
    if (filtered === undefined) delete next.coreTools;
    else next.coreTools = filtered;
    return;
  }
  if (next.coreTools !== true || env.coreToolNames === undefined) return;
  const filtered = filterNamedTools(env.coreToolNames, disabled);
  if (filtered === undefined) delete next.coreTools;
  else next.coreTools = [...filtered];
}

function applyDisabledToolLists(
  next: ToolPolicy,
  disabled: ReadonlySet<string>,
  env: RoutingEnvView,
): void {
  if (next.mcpTools !== undefined) {
    const remaining = next.mcpTools.filter((ref) => !disabled.has(ref.tool));
    next.mcpTools = remaining.length === 0 ? undefined : remaining;
  }
  applyDisabledCoreTools(next, disabled, env);
  if (next.pluginTools !== undefined) {
    next.pluginTools = filterNamedTools(next.pluginTools, disabled);
  }
}

function applyProviderToolPolicy(
  policy: ToolPolicy,
  provider: ProviderConfigSnapshot,
  env: RoutingEnvView,
): ToolPolicy {
  const next = clonePolicy(policy);
  if (provider.tools.enabled !== true) {
    return { preapproved: [], unmatched: policy.unmatched };
  }
  const disabled = new Set(provider.tools.disabledTools ?? []);
  if (disabled.size === 0) return next;
  next.preapproved = filterDisabledRefs(next.preapproved, disabled);
  applyDisabledToolLists(next, disabled, env);
  if (next.web === true && disabled.has('web_search') && disabled.has('web_read')) {
    delete next.web;
  }
  return next;
}

interface PolicySourceGrant {
  enabled: boolean;
  allowedTools?: string[];
  deniedTools?: string[];
}

function policyMcpGrants(
  policy: ToolPolicy,
  base: ToolGrants,
): Record<string, PolicySourceGrant> | undefined {
  if (policy.mcpServers === undefined && policy.mcpTools === undefined) return undefined;
  const servers = new Set<string>([
    ...(policy.mcpServers ?? []),
    ...(policy.mcpTools?.map((ref) => ref.server) ?? []),
  ]);
  const result: Record<string, PolicySourceGrant> = {};
  for (const server of servers) {
    const allowedTools = policy.mcpTools
      ?.filter((ref) => ref.server === server)
      .map((ref) => ref.tool);
    if (policy.mcpTools !== undefined && allowedTools !== undefined && allowedTools.length === 0) {
      continue;
    }
    const baseGrant = base.mcpServers?.[server];
    result[server] = {
      enabled: true,
      ...(allowedTools !== undefined ? { allowedTools } : {}),
      ...(baseGrant?.deniedTools !== undefined ? { deniedTools: [...baseGrant.deniedTools] } : {}),
    };
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function addPolicyPluginEntry(
  result: Record<string, PolicySourceGrant>,
  base: ToolGrants,
  entry: string,
): void {
  const baseGrant = base.pluginTools?.[entry];
  if (baseGrant !== undefined) {
    result[entry] = { ...baseGrant };
    return;
  }
  for (const [pluginId, grant] of Object.entries(base.pluginTools ?? {})) {
    if (!isMcpToolAllowed(grant, entry)) continue;
    const existing = result[pluginId];
    if (existing === undefined) {
      result[pluginId] = { enabled: true, allowedTools: [entry] };
      continue;
    }
    if (existing.allowedTools !== undefined && !existing.allowedTools.includes(entry)) {
      existing.allowedTools = [...existing.allowedTools, entry];
    }
  }
}

function policyPluginGrants(
  policy: ToolPolicy,
  base: ToolGrants,
): Record<string, PolicySourceGrant> | undefined {
  if (policy.pluginTools === undefined || policy.pluginTools.length === 0) return undefined;
  const result: Record<string, PolicySourceGrant> = {};
  for (const entry of policy.pluginTools) {
    addPolicyPluginEntry(result, base, entry);
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function policyToGrants(policy: ToolPolicy, base: ToolGrants): ToolGrants {
  const grants: ToolGrants = {};
  if (policy.web === true) grants.web = true;
  if (policy.network === true) grants.network = true;
  const mcpServers = policyMcpGrants(policy, base);
  if (mcpServers !== undefined) grants.mcpServers = mcpServers;
  if (policy.coreTools === true) grants.coreTools = true;
  else if (Array.isArray(policy.coreTools) && policy.coreTools.length > 0) {
    grants.coreTools = [...policy.coreTools];
  }
  const pluginTools = policyPluginGrants(policy, base);
  if (pluginTools !== undefined) grants.pluginTools = pluginTools;
  if (policy.harnessTier === 'workspace' || policy.harnessTier === 'host') {
    grants.harnessTier = policy.harnessTier;
    if (policy.harnessTier === 'host') grants.hostConsent = true;
  }
  return grants;
}

function validateNodeModel(
  route: Route,
  provider: ProviderConfigSnapshot,
  path: string,
  issues: RouteValidationIssue[],
): boolean {
  if (route.model !== undefined && provider.models?.hidden.includes(route.model) === true) {
    addIssue(
      issues,
      `${path}.model`,
      'no_compatible_provider',
      `Model ${route.model} is hidden for provider ${route.configId}`,
    );
    return false;
  }
  const models = provider.catalog?.models ?? [];
  if (route.model !== undefined && models.length > 0) {
    if (models.some((model) => model.id === route.model)) return true;
    addIssue(
      issues,
      `${path}.model`,
      'no_compatible_provider',
      `Model ${route.model} is not available for provider ${route.configId}`,
    );
    return false;
  }
  if (route.model === undefined && models.length === 0) {
    addIssue(
      issues,
      `${path}.model`,
      'invalid_request',
      `Route must specify a model when provider ${route.configId} has no discovered models`,
    );
    return false;
  }
  return true;
}

function appendIssues(
  target: RouteValidationIssue[],
  source: readonly RouteValidationIssue[],
): void {
  for (const issue of source) {
    if (target.length >= MAX_VALIDATION_ISSUES) return;
    target.push(issue);
  }
}

function validateRouteNodeEnvironment(
  route: Route,
  routePolicy: ToolPolicy,
  routeGrants: ToolGrants,
  path: string,
  env: RoutingEnvironment,
  view: RoutingEnvView,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  issues: RouteValidationIssue[],
): void {
  if (
    typeof route.configId !== 'string' ||
    route.configId.trim().length === 0 ||
    route.configId.length > LLM_ID_MAX_LENGTH
  ) {
    return;
  }
  const provider = env.getProvider(route.configId);
  if (provider === undefined) {
    addIssue(
      issues,
      `${path}.configId`,
      'provider_not_configured',
      `Provider configuration ${route.configId} is not configured`,
    );
    return;
  }
  if (!provider.enabled || provider.status.state === 'disabled') {
    addIssue(
      issues,
      `${path}.configId`,
      'provider_not_configured',
      `Provider configuration ${route.configId} is disabled`,
    );
    return;
  }
  if (validateNodeModel(route, provider, path, issues)) {
    const modelSelection = selectCompatibleModel(provider, route.model, {}, routePolicy, undefined);
    if (!modelSelection.ok) {
      addIssue(issues, path, modelSelection.code, modelSelection.error.message);
    }
  }
  if (route.toolPolicy === undefined) return;
  appendIssues(
    issues,
    validatePolicySources(
      route.toolPolicy,
      routeGrants,
      groups,
      consents,
      view,
      `${path}.toolPolicy`,
    ),
  );
}

export interface RouteResolutionPolicies {
  routePolicy: ToolPolicy;
  taskPolicy?: ToolPolicy | undefined;
}

interface ConfigValidationContext {
  env: RoutingEnvironment;
  view: RoutingEnvView;
  groups: ToolGroupsSettings;
  consents: ConsentSettings;
  issues: RouteValidationIssue[];
}

interface RouteEntryToValidate {
  route: Route;
  routeKey: string;
  path: string;
}

function validatePurposeNames(purposes: unknown, issues: RouteValidationIssue[]): void {
  if (typeof purposes !== 'object' || purposes === null || Array.isArray(purposes)) {
    addIssue(issues, 'purposes', 'invalid_request', 'Purposes must be an object');
    return;
  }
  const purposeKeys = Object.keys(purposes);
  if (purposeKeys.length > LLM_ROUTING_MAX_PURPOSES) {
    addIssue(
      issues,
      'purposes',
      'invalid_request',
      `Routing may contain at most ${LLM_ROUTING_MAX_PURPOSES} purpose overrides`,
    );
  }
  for (const key of purposeKeys) {
    if (key.trim().length === 0 || key.length > LLM_PURPOSE_MAX_LENGTH) {
      addIssue(issues, `purposes.${key}`, 'invalid_request', 'Purpose name is invalid');
    }
  }
}

function isValidSpendingCap(cap: unknown): boolean {
  if (typeof cap !== 'object' || cap === null) return false;
  const record = cap as { period?: unknown; capUsd?: unknown };
  if (record.period !== 'daily') return false;
  if (typeof record.capUsd !== 'number' || !Number.isFinite(record.capUsd)) return false;
  return record.capUsd >= 0 && record.capUsd <= LLM_TASK_MAX_COST_USD;
}

function validateConfigHeader(config: RoutingConfig, issues: RouteValidationIssue[]): void {
  if (typeof config.defaultRoute !== 'object' || config.defaultRoute === null) {
    addIssue(issues, 'defaultRoute', 'invalid_request', 'A default route is required');
  }
  validatePurposeNames(config.purposes, issues);
  if (config.spendingCap !== undefined && !isValidSpendingCap(config.spendingCap)) {
    addIssue(issues, 'spendingCap', 'invalid_request', 'Spending cap is invalid');
  }
  if (config.updatedAt !== undefined) {
    if (
      typeof config.updatedAt !== 'string' ||
      config.updatedAt.length > LLM_TIMESTAMP_MAX_LENGTH
    ) {
      addIssue(issues, 'updatedAt', 'invalid_request', 'updatedAt timestamp is invalid');
    }
  }
}

function collectRoutesToValidate(
  config: RoutingConfig,
  issues: RouteValidationIssue[],
): RouteEntryToValidate[] {
  const routes: RouteEntryToValidate[] = [];
  if (typeof config.defaultRoute === 'object' && config.defaultRoute !== null) {
    routes.push({ route: config.defaultRoute, routeKey: 'default', path: 'defaultRoute' });
  }
  const purposes = config.purposes;
  if (typeof purposes !== 'object' || purposes === null || Array.isArray(purposes)) return routes;
  for (const key of Object.keys(purposes)) {
    const route = purposes[key];
    if (typeof route !== 'object' || route === null) {
      addIssue(issues, `purposes.${key}`, 'invalid_request', 'Purpose route must be an object');
      continue;
    }
    routes.push({ route, routeKey: key, path: `purposes.${key}` });
  }
  return routes;
}

function validateFallbackNodePolicy(
  entry: RouteEntryToValidate,
  node: { route: Route; path: string },
  rootPolicy: ToolPolicy,
  routeGrants: ToolGrants,
  ctx: ConfigValidationContext,
): void {
  if (node.route === entry.route || node.route.toolPolicy === undefined) return;
  if (!isValidToolPolicyShape(node.route.toolPolicy)) {
    addIssue(
      ctx.issues,
      `${node.path}.toolPolicy`,
      'invalid_request',
      'Fallback tool policy is malformed',
    );
    return;
  }
  const intersection = intersectToolPolicies(rootPolicy, node.route.toolPolicy);
  if (!intersection.ok) {
    addIssue(
      ctx.issues,
      `${node.path}.toolPolicy`,
      'invalid_request',
      `Fallback tool policy must not exceed the route policy: ${intersection.message}`,
    );
    return;
  }
  appendIssues(
    ctx.issues,
    validatePolicySources(
      node.route.toolPolicy,
      routeGrants,
      ctx.groups,
      ctx.consents,
      ctx.view,
      `${node.path}.toolPolicy`,
    ),
  );
}

function validateRouteNodeForConfig(
  entry: RouteEntryToValidate,
  node: { route: Route; path: string },
  rootPolicy: ToolPolicy,
  routeGrants: ToolGrants,
  ctx: ConfigValidationContext,
): void {
  validateRouteStructure(node.route, node.path, ctx.issues);
  validateFallbackNodePolicy(entry, node, rootPolicy, routeGrants, ctx);
  const nodePolicy = node.route.toolPolicy ?? rootPolicy;
  validateRouteNodeEnvironment(
    node.route,
    isValidToolPolicyShape(nodePolicy) ? nodePolicy : defaultToolPolicy(),
    routeGrants,
    node.path,
    ctx.env,
    ctx.view,
    ctx.groups,
    ctx.consents,
    ctx.issues,
  );
}

function validateRouteEntry(entry: RouteEntryToValidate, ctx: ConfigValidationContext): void {
  const tree = collectRouteTree(entry.route, entry.path);
  if (!tree.ok) {
    addIssue(ctx.issues, entry.path, 'invalid_request', tree.message);
    return;
  }
  const routeGrants = ctx.env.getRouteGrants?.(entry.routeKey) ?? {};
  const rootPolicy = entry.route.toolPolicy ?? defaultToolPolicy();
  if (!isValidToolPolicyShape(rootPolicy)) {
    addIssue(
      ctx.issues,
      `${entry.path}.toolPolicy`,
      'invalid_request',
      'Route tool policy is malformed',
    );
    return;
  }
  for (const node of tree.tree.entries) {
    validateRouteNodeForConfig(entry, node, rootPolicy, routeGrants, ctx);
  }
}

/**
 * Validates the routing config structurally and against current providers, catalogs, tool
 * sources, groups, consents and route grants.
 */
export function validateRoutingConfig(
  config: RoutingConfig,
  env: RoutingEnvironment,
): RouteValidationResult {
  if (typeof config !== 'object' || config === null) {
    return {
      ok: false,
      errors: [{ path: '', code: 'invalid_request', message: 'Routing config is required' }],
    };
  }
  const issues: RouteValidationIssue[] = [];
  validateConfigHeader(config, issues);
  const ctx: ConfigValidationContext = {
    env,
    view: envViewFrom(env),
    groups: env.getToolGroups(),
    consents: env.getConsents(),
    issues,
  };
  for (const entry of collectRoutesToValidate(config, issues)) {
    validateRouteEntry(entry, ctx);
  }
  return issues.length > 0 ? { ok: false, errors: issues } : { ok: true };
}

function selectExplicitTaskRoute(
  request: TaskRequest,
  env: RoutingEnvironment,
): { ok: true; route: Route; routeKey: string } | RouteResolutionFailure {
  const explicit = request.route;
  if (explicit === undefined) {
    return failureResult('invalid_request', 'Explicit task route is required');
  }
  const config = env.getRoutingConfig();
  let routeKey = 'default';
  let baseRoute: Route | undefined;
  if (config !== undefined) {
    const purposes = config.purposes ?? {};
    const hasPurpose =
      typeof request.purpose === 'string' &&
      request.purpose.length > 0 &&
      Object.prototype.hasOwnProperty.call(purposes, request.purpose);
    routeKey = hasPurpose && typeof request.purpose === 'string' ? request.purpose : 'default';
    baseRoute = hasPurpose ? purposes[request.purpose as string] : config.defaultRoute;
  }
  const inheritedPolicy =
    baseRoute !== undefined &&
    baseRoute !== null &&
    typeof baseRoute === 'object' &&
    baseRoute.toolPolicy !== undefined
      ? { toolPolicy: baseRoute.toolPolicy }
      : {};
  return {
    ok: true,
    route: {
      configId: explicit.configId,
      model: explicit.model,
      ...inheritedPolicy,
    },
    routeKey,
  };
}

function selectRouteForTask(
  config: RoutingConfig,
  purpose: string | undefined,
): { ok: true; route: Route; routeKey: string } | RouteResolutionFailure {
  const purposes = config.purposes ?? {};
  const hasPurpose =
    typeof purpose === 'string' &&
    purpose.length > 0 &&
    Object.prototype.hasOwnProperty.call(purposes, purpose);
  const route = hasPurpose ? purposes[purpose] : config.defaultRoute;
  if (route === undefined || route === null || typeof route !== 'object') {
    return failureResult('provider_not_configured', 'No default provider route is configured');
  }
  const routeKey = hasPurpose && typeof purpose === 'string' ? purpose : 'default';
  return { ok: true, route, routeKey };
}

function validateFallbackPoliciesForResolve(
  route: Route,
  entries: readonly RouteTreeEntry[],
  rootPolicy: ToolPolicy,
  routeGrants: ToolGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  view: RoutingEnvView,
): RouteResolutionFailure | undefined {
  for (const node of entries) {
    if (node.route === route) continue;
    const policy = node.route.toolPolicy;
    if (policy === undefined) continue;
    if (!isValidToolPolicyShape(policy)) {
      return failureResult('invalid_request', 'Fallback tool policy is malformed');
    }
    const intersection = intersectToolPolicies(rootPolicy, policy);
    if (!intersection.ok) {
      return failureResult(
        intersection.code,
        `Fallback tool policy must not exceed the route policy: ${intersection.message}`,
      );
    }
    const issues = validatePolicySources(
      policy,
      routeGrants,
      groups,
      consents,
      view,
      'fallback.toolPolicy',
    );
    if (issues.length > 0) return firstIssueFailure(issues);
  }
  return undefined;
}

function validateResolvePolicies(
  route: Route,
  entries: readonly RouteTreeEntry[],
  request: TaskRequest,
  routeGrants: ToolGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  view: RoutingEnvView,
): { ok: true; policy: ToolPolicy } | RouteResolutionFailure {
  const rootPolicy = route.toolPolicy ?? defaultToolPolicy();
  if (!isValidToolPolicyShape(rootPolicy)) {
    return failureResult('invalid_request', 'Route tool policy is malformed');
  }
  const routePolicyIssues = validatePolicySources(
    rootPolicy,
    routeGrants,
    groups,
    consents,
    view,
    'toolPolicy',
  );
  if (routePolicyIssues.length > 0) return firstIssueFailure(routePolicyIssues);
  let effectivePolicy = rootPolicy;
  if (request.toolPolicy !== undefined) {
    if (!isValidToolPolicyShape(request.toolPolicy)) {
      return failureResult('invalid_request', 'Task tool policy is malformed');
    }
    const intersection = intersectToolPolicies(rootPolicy, request.toolPolicy);
    if (!intersection.ok) return failureResult(intersection.code, intersection.message);
    effectivePolicy = intersection.policy;
  }
  const fallbackFailure = validateFallbackPoliciesForResolve(
    route,
    entries,
    rootPolicy,
    routeGrants,
    groups,
    consents,
    view,
  );
  if (fallbackFailure !== undefined) return fallbackFailure;
  return { ok: true, policy: effectivePolicy };
}

function checkCallerGrantsForRoute(
  callerGrants: readonly CallerGrant[] | undefined,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
): RouteResolutionFailure | undefined {
  if (callerGrants === undefined) return undefined;
  if (!callerGrants.includes('llm.generate')) {
    return failureResult('unauthorized', 'Caller is not granted llm.generate');
  }
  const toolsUsed = policyRequestsTools(policy) || requestedRequiresTools(taskTools);
  if (toolsUsed && !callerGrants.includes('llm.tools')) {
    return failureResult('unauthorized', 'Caller is not granted llm.tools');
  }
  return undefined;
}

function evaluateRouteNode(
  node: RouteTreeEntry,
  env: RoutingEnvironment,
  requirements: TaskCapabilityRequirements,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
  view: RoutingEnvView,
): { ok: true; candidate: SelectedCandidate } | RouteResolutionFailure {
  const route = node.route;
  if (
    typeof route.configId !== 'string' ||
    route.configId.trim().length === 0 ||
    route.configId.length > LLM_ID_MAX_LENGTH
  ) {
    return failureResult('invalid_request', 'Route configId is invalid');
  }
  if (
    route.model !== undefined &&
    (typeof route.model !== 'string' ||
      route.model.trim().length === 0 ||
      route.model.length > LLM_MODEL_ID_MAX_LENGTH)
  ) {
    return failureResult('invalid_request', 'Route model is invalid');
  }
  const provider = env.getProvider(route.configId);
  if (provider === undefined) {
    return failureResult(
      'provider_not_configured',
      `Provider configuration ${route.configId} is not configured`,
    );
  }
  if (!provider.enabled || provider.status.state === 'disabled') {
    return failureResult(
      'provider_not_configured',
      `Provider configuration ${route.configId} is disabled`,
    );
  }
  const selection = selectCompatibleModel(provider, route.model, requirements, policy, taskTools);
  if (!selection.ok) return selection;
  return {
    ok: true,
    candidate: {
      provider,
      model: selection.model,
      policy: applyProviderToolPolicy(policy, provider, view),
    },
  };
}

function collectRouteCandidates(
  entries: readonly RouteTreeEntry[],
  env: RoutingEnvironment,
  requirements: TaskCapabilityRequirements,
  policy: ToolPolicy,
  taskTools: TaskToolRequirements | undefined,
  view: RoutingEnvView,
): { candidates: SelectedCandidate[]; failures: RouteResolutionFailure[] } {
  const candidates: SelectedCandidate[] = [];
  const failures: RouteResolutionFailure[] = [];
  for (const node of entries) {
    const result = evaluateRouteNode(node, env, requirements, policy, taskTools, view);
    if (result.ok) candidates.push(result.candidate);
    else failures.push(result);
  }
  return { candidates, failures };
}

function chooseResolutionFailure(
  failures: readonly RouteResolutionFailure[],
): RouteResolutionFailure {
  const configuredFailure = failures.find((entry) => entry.code !== 'provider_not_configured');
  if (configuredFailure !== undefined) return configuredFailure;
  const first = failures[0];
  if (first !== undefined) return first;
  return failureResult('provider_not_configured', 'No enabled provider is configured');
}

function isFallbackDuplicate(
  fallback: readonly RouteFallbackSnapshot[],
  candidate: SelectedCandidate,
): boolean {
  return fallback.some(
    (entry) => entry.configId === candidate.provider.id && entry.model === candidate.model.id,
  );
}

function buildRouteFallbacks(
  candidates: readonly SelectedCandidate[],
  primary: SelectedCandidate,
): RouteFallbackSnapshot[] {
  const fallback: RouteFallbackSnapshot[] = [];
  for (const candidate of candidates.slice(1)) {
    if (fallback.length >= LLM_ROUTE_FALLBACK_MAX_COUNT) break;
    if (candidate.provider.id === primary.provider.id && candidate.model.id === primary.model.id) {
      continue;
    }
    if (isFallbackDuplicate(fallback, candidate)) continue;
    fallback.push({
      configId: candidate.provider.id,
      providerType: candidate.provider.type,
      model: candidate.model.id,
    });
  }
  return fallback;
}

function strippedCapabilityRequirements(
  requirements: TaskCapabilityRequirements | undefined,
): TaskCapabilityRequirements | undefined {
  if (requirements === undefined) return undefined;
  const result: TaskCapabilityRequirements = {};
  if (requirements.structuredOutput !== undefined) {
    result.structuredOutput = requirements.structuredOutput;
  }
  if (requirements.vision !== undefined) result.vision = requirements.vision;
  if (requirements.minContextTokens !== undefined) {
    result.minContextTokens = requirements.minContextTokens;
  }
  if (requirements.costReporting !== undefined) {
    result.costReporting = requirements.costReporting;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function resolveNoToolsRoute(
  request: TaskRequest,
  tree: RouteTree,
  routeKey: string,
  options: RouteResolveOptions,
  env: RoutingEnvironment,
): RouteResolutionResult {
  const policy = defaultToolPolicy();
  const callerFailure = checkCallerGrantsForRoute(options.callerGrants, policy, undefined);
  if (callerFailure !== undefined) return callerFailure;
  const requirements = strippedCapabilityRequirements(request.requiredCapabilities) ?? {};
  const view = envViewFrom(env);
  const evaluated = collectRouteCandidates(
    tree.entries,
    env,
    requirements,
    policy,
    undefined,
    view,
  );
  if (evaluated.candidates.length === 0) return chooseResolutionFailure(evaluated.failures);
  const primary = evaluated.candidates[0] as SelectedCandidate;
  const fallback = buildRouteFallbacks(evaluated.candidates, primary);
  const snapshot: RouteSnapshot = {
    configId: primary.provider.id,
    providerType: primary.provider.type,
    model: primary.model.id,
    toolPolicy: clonePolicy(policy),
    workspaceId: options.workspaceId ?? null,
    fallbacks: fallback,
  };
  return {
    ok: true,
    routeKey,
    snapshot,
    provider: primary.provider,
    model: primary.model,
    policy,
    grants: {},
  };
}

/** True when the provider can enforce the tutor-only tool set for this model. */
export function supportsTutorToolExecution(
  providerType: string,
  capabilities: ProviderCapabilities,
  model: CatalogModel,
): boolean {
  if (providerType === 'omp') return supportsIsolatedTutorMcp(providerType, capabilities);
  if (HARNESS_PROVIDER_TYPES[providerType] === true) return false;
  return capabilities.toolCalling === true && model.supportsTools === true;
}

function tutorDiscoveryAllowed(chat: TaskRequest['chat']): boolean {
  const tutor = chat?.tutor;
  if (tutor === undefined) return false;
  if (tutor.intent !== 'conversation' || tutor.stepId !== undefined) return false;
  const widgets = tutor.widgets;
  return (
    Array.isArray(widgets) &&
    widgets.length > 0 &&
    widgets.every((widget) => typeof widget === 'string' && widget.trim().length > 0)
  );
}

function resolveTutorRoute(
  request: TaskRequest,
  tree: RouteTree,
  routeKey: string,
  options: RouteResolveOptions,
  env: RoutingEnvironment,
): RouteResolutionResult {
  if (
    request.tools !== undefined ||
    request.toolPolicy !== undefined ||
    request.workspace !== undefined
  ) {
    return failureResult(
      'invalid_request',
      'Tutor chat submissions cannot carry tools, tool policy or workspace',
    );
  }
  if (options.callerGrants !== undefined && !options.callerGrants.includes('llm.generate')) {
    return failureResult('unauthorized', 'Caller is not granted llm.generate');
  }
  const rootEntry = tree.entries[0];
  if (rootEntry === undefined) return failureResult('provider_not_configured', 'No route');
  const requirements = strippedCapabilityRequirements(request.requiredCapabilities) ?? {};
  const denyPolicy = defaultToolPolicy();
  const view = envViewFrom(env);
  const evaluated = evaluateRouteNode(rootEntry, env, requirements, denyPolicy, undefined, view);
  if (!evaluated.ok) return evaluated;
  const { provider, model } = evaluated.candidate;
  if (provider.tools.enabled !== true) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} tool policy disables tutor tools`,
    );
  }
  if (!supportsTutorToolExecution(provider.type, provider.capabilities, model)) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} cannot enforce the tutor tool set`,
    );
  }
  const routeGrants = options.routeGrants ?? env.getRouteGrants?.(routeKey) ?? {};
  const narrowed = narrowTutorToolNames(
    [
      rootEntry.route.toolPolicy?.coreTools,
      routeGrants.coreTools,
      options.taskGrantsCap?.coreTools,
    ],
    provider.tools.disabledTools ?? [],
    options.discoveryGranted,
  );
  const allowed = tutorDiscoveryAllowed(request.chat)
    ? narrowed
    : narrowed.filter((name) => !isTutorDiscoveryToolName(name));
  if (allowed.length === 0) {
    return failureResult(
      'no_compatible_provider',
      `Provider ${provider.id} has no authorized tutor tools`,
    );
  }
  const policy: ToolPolicy = {
    coreTools: [...allowed],
    preapproved: allowed.map((name) => ({ kind: 'tool', name })),
    unmatched: 'deny',
  };
  const snapshot: RouteSnapshot = {
    configId: provider.id,
    providerType: provider.type,
    model: model.id,
    toolPolicy: clonePolicy(policy),
    workspaceId: options.workspaceId ?? null,
    fallbacks: [],
  };
  return {
    ok: true,
    routeKey,
    snapshot,
    provider,
    model,
    policy,
    grants: { coreTools: [...allowed] },
  };
}

/** Resolves the route for a task submission and captures an independent RouteSnapshot. */
export function resolveTaskRoute(
  request: TaskRequest,
  options: RouteResolveOptions,
  env: RoutingEnvironment,
): RouteResolutionResult {
  const config = env.getRoutingConfig();
  let selected: { ok: true; route: Route; routeKey: string } | RouteResolutionFailure;
  if (request.route !== undefined) {
    selected = selectExplicitTaskRoute(request, env);
  } else {
    if (config === undefined) {
      return failureResult('provider_not_configured', 'No provider is configured');
    }
    selected = selectRouteForTask(config, request.purpose);
  }
  if (!selected.ok) return selected;
  const { route, routeKey } = selected;
  const tree = collectRouteTree(route, request.route !== undefined ? 'route' : 'defaultRoute');
  if (!tree.ok) return failureResult('invalid_request', tree.message);
  if (tree.tree.count > LLM_ROUTE_FALLBACK_MAX_COUNT + 1) {
    return failureResult(
      'invalid_request',
      `Route fallback chain exceeds ${LLM_ROUTE_FALLBACK_MAX_COUNT} fallback routes`,
    );
  }
  if (chatHasTutor(request.chat)) {
    return resolveTutorRoute(request, tree.tree, routeKey, options, env);
  }
  if (
    request.chat !== undefined ||
    request.purpose === 'program-generation' ||
    request.purpose === EXERCISE_GENERATION_PURPOSE
  ) {
    return resolveNoToolsRoute(request, tree.tree, routeKey, options, env);
  }

  const groups = env.getToolGroups();
  const consents = env.getConsents();
  const view = envViewFrom(env);
  const routeGrants = options.routeGrants ?? env.getRouteGrants?.(routeKey) ?? {};
  const policyResult = validateResolvePolicies(
    route,
    tree.tree.entries,
    request,
    routeGrants,
    groups,
    consents,
    view,
  );
  if (!policyResult.ok) return policyResult;
  const effectivePolicy = policyResult.policy;
  const taskGrants = options.taskGrantsCap ?? routeGrants;
  const taskTools = request.tools;
  const taskIssues = validateTaskTools(
    taskTools,
    effectivePolicy,
    routeGrants,
    taskGrants,
    groups,
    consents,
    view,
  );
  if (taskIssues.length > 0) return firstIssueFailure(taskIssues);
  const callerFailure = checkCallerGrantsForRoute(options.callerGrants, effectivePolicy, taskTools);
  if (callerFailure !== undefined) return callerFailure;

  const requirements = request.requiredCapabilities ?? {};
  const evaluated = collectRouteCandidates(
    tree.tree.entries,
    env,
    requirements,
    effectivePolicy,
    taskTools,
    view,
  );
  if (evaluated.candidates.length === 0) {
    return chooseResolutionFailure(evaluated.failures);
  }
  const primary = evaluated.candidates[0] as SelectedCandidate;
  const fallback = buildRouteFallbacks(evaluated.candidates, primary);
  const gatedBase = gateToolGrants(taskGrants, groups, consents).grants;
  const grants = intersectToolGrants(gatedBase, policyToGrants(primary.policy, gatedBase));
  const snapshot: RouteSnapshot = {
    configId: primary.provider.id,
    providerType: primary.provider.type,
    model: primary.model.id,
    toolPolicy: clonePolicy(primary.policy),
    workspaceId: options.workspaceId ?? null,
    fallbacks: fallback,
  };
  return {
    ok: true,
    routeKey,
    snapshot,
    provider: primary.provider,
    model: primary.model,
    policy: primary.policy,
    grants,
  };
}

export class RoutingService {
  private readonly env: RoutingEnvironment;

  constructor(env: RoutingEnvironment) {
    this.env = env;
  }

  validateRoutingConfig(config: RoutingConfig): RouteValidationResult {
    return validateRoutingConfig(config, this.env);
  }

  resolve(request: TaskRequest, options: RouteResolveOptions = {}): RouteResolutionResult {
    return resolveTaskRoute(request, options, this.env);
  }
}

/** Route grant key for a purpose: the purpose name when overridden, otherwise `default`. */
export function routeKeyForPurpose(config: RoutingConfig, purpose?: string): string {
  if (
    purpose !== undefined &&
    Object.prototype.hasOwnProperty.call(config.purposes ?? {}, purpose)
  ) {
    return purpose;
  }
  return 'default';
}
