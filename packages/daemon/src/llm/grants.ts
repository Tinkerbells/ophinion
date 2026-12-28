// Tool grants, consents and daemon tool group settings. Default deny; every source grant is
// explicit, tasks may only narrow route grants and revocations cancel bound active tasks.

import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CALLER_GRANTS,
  HARNESS_PERMISSION_TIERS,
  LLM_CALLER_ID_MAX_LENGTH,
  LLM_ID_MAX_LENGTH,
  LLM_TOOL_LIST_MAX_COUNT,
  LLM_TOOL_NAME_MAX_LENGTH,
  TOOL_GROUPS,
  type CallerGrant,
  type ChatTurn,
  type HarnessPermissionTier,
  type TaskToolRequirements,
  type ToolGrants,
  type ToolGroup,
  type ToolSourceGrant,
  type ToolGroupsSettings,
} from '@ophinion/protocol/llm';

export const TUTOR_TOOL_NAMES = [
  'learning.get_plan',
  'learning.get_progress',
  'learning.get_concept',
  'learning.get_active_step',
  'learning.present',
  'learning.propose_assessment',
] as const;

/** Widget discovery tools enabled only by an explicit route coreTools array naming both. */
export const TUTOR_DISCOVERY_TOOL_NAMES = ['ui.search', 'ui.describe'] as const;

const TUTOR_TOOL_LOOKUP: Record<string, true> = {
  'learning.get_plan': true,
  'learning.get_progress': true,
  'learning.get_concept': true,
  'learning.get_active_step': true,
  'learning.present': true,
  'learning.propose_assessment': true,
  'ui.search': true,
  'ui.describe': true,
};

export function isTutorToolName(name: string): boolean {
  return TUTOR_TOOL_LOOKUP[name] === true;
}

/** True for the scoped discovery tools that require an explicitly extended route grant. */
export function isTutorDiscoveryToolName(name: string): boolean {
  return name === 'ui.search' || name === 'ui.describe';
}

export function tutorToolWireAlias(name: string): string {
  const sanitized = name.replace(/[^A-Za-z0-9_-]/g, '_');
  return `core_${sanitized}`.slice(0, 64);
}

export function chatHasTutor(chat: ChatTurn | undefined): boolean {
  return chat !== undefined && 'tutor' in chat && chat.tutor !== undefined;
}

/** Internal caller used only by durable exercise generation tasks; never client-addressable. */
export const EXERCISE_GENERATION_CALLER_ID = 'ophinion.exercise-generation';

/** Task purpose for durable exercise generation; always tool-free. */
export const EXERCISE_GENERATION_PURPOSE = 'exercise-generation';

/** True for chat envelopes (including tutor turns), program generation and exercise generation. */
export function isToolFreeRequest(request: { chat?: ChatTurn; purpose?: string }): boolean {
  return (
    request.chat !== undefined ||
    request.purpose === 'program-generation' ||
    request.purpose === EXERCISE_GENERATION_PURPOSE
  );
}

export function isTutorChatRequest(
  input: { chat?: ChatTurn } | { request: { chat?: ChatTurn } },
): boolean {
  const chat = 'request' in input ? input.request.chat : input.chat;
  return chatHasTutor(chat);
}

/**
 * Intersects the exact tutor allowlist with explicit core-tool limits and provider exclusions.
 * Tri-state per-model choice: `undefined` enables discovery only through a route grant limit
 * (`limits[1]`) naming both; `false` is an explicit model veto even when the route names both;
 * `true` starts from all eight and intersects the remaining limits. Root policy, `true`, task
 * caps and inherited limits never add discovery, and it is omitted as a pair if either tool is
 * missing after all filters.
 */
export function narrowTutorToolNames(
  limits: readonly (boolean | readonly string[] | undefined)[],
  disabledTools: readonly string[] = [],
  discoveryGranted?: boolean,
): string[] {
  const routeGrants = limits[1];
  const routeNamesBoth =
    Array.isArray(routeGrants) &&
    TUTOR_DISCOVERY_TOOL_NAMES.every((name) => routeGrants.includes(name));
  const wantsDiscovery =
    discoveryGranted === false ? false : discoveryGranted === true || routeNamesBoth;
  let allowed: string[] = wantsDiscovery
    ? [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES]
    : [...TUTOR_TOOL_NAMES];
  for (const limit of limits) {
    if (limit === undefined || limit === true) continue;
    if (limit === false) return [];
    allowed = allowed.filter((name) => limit.includes(name));
  }
  if (disabledTools.length > 0) {
    const disabled = new Set(disabledTools);
    allowed = allowed.filter(
      (name) =>
        !disabled.has(name) &&
        !disabled.has(`core:${name}`) &&
        !disabled.has(tutorToolWireAlias(name)),
    );
  }
  if (wantsDiscovery && TUTOR_DISCOVERY_TOOL_NAMES.some((name) => !allowed.includes(name))) {
    return allowed.filter((name) => !isTutorDiscoveryToolName(name));
  }
  return allowed;
}

export interface ConsentSettings {
  web: boolean;
  network: boolean;
  host: boolean;
  privateNetwork: boolean;
}

export type ConsentName = keyof ConsentSettings;

export type GrantDenyReason =
  | 'caller_generate_denied'
  | 'caller_tools_denied'
  | 'tools_disabled'
  | 'tool_group_disabled'
  | 'web_not_granted'
  | 'web_consent'
  | 'network_not_granted'
  | 'network_consent'
  | 'mcp_not_granted'
  | 'core_not_granted'
  | 'plugin_not_granted'
  | 'harness_tier_not_granted'
  | 'host_consent'
  | 'request_exceeds_grant';

export type GrantFailureCode = 'unauthorized' | 'no_compatible_provider' | 'invalid_request';

export interface GrantFailure {
  ok: false;
  code: GrantFailureCode;
  reason: GrantDenyReason;
  message: string;
}

export interface GrantSuccess {
  ok: true;
  effective: ToolGrants;
}

export type GrantResolution = GrantSuccess | GrantFailure;

export interface GrantDenial {
  reason: GrantDenyReason;
  message: string;
}

export interface GatedGrants {
  grants: ToolGrants;
  denials: GrantDenial[];
}

export interface ResolveTaskGrantsInput {
  routeGrants?: ToolGrants | undefined;
  /** Optional stored task-level cap; never widens the route grant. */
  taskGrantsCap?: ToolGrants | undefined;
  requested?: TaskToolRequirements | undefined;
  groups: ToolGroupsSettings;
  consents: ConsentSettings;
  /** When provided, llm.generate and (for tool tasks) llm.tools are enforced. */
  callerGrants?: readonly CallerGrant[] | undefined;
  /** Force the llm.tools check even when no source is enabled yet. */
  toolsRequired?: boolean | undefined;
  /** Chat envelopes and program generation never inherit route/task tool grants. */
  toolFree?: boolean | undefined;
}

const MAX_GRANT_SOURCES = 256;
const MAX_CALLERS = 256;
const MAX_ROUTE_GRANTS = 256;
const MAX_TASK_GRANTS = 1024;
const MAX_TASK_BINDINGS = 1024;
const SAFE_KEY_REJECT = new Set(['__proto__', 'prototype', 'constructor']);
const CALLER_GRANT_SET = new Set<string>(CALLER_GRANTS);
const HARNESS_TIER_RANK: Record<HarnessPermissionTier, number> = {
  no_tools: 0,
  workspace: 1,
  host: 2,
};

export class GrantStoreError extends Error {
  readonly code: 'invalid_request' | 'too_large';

  constructor(code: 'invalid_request' | 'too_large', message: string) {
    super(message);
    this.name = 'GrantStoreError';
    this.code = code;
  }
}

export function createDefaultToolGroups(): ToolGroupsSettings {
  return {
    enabled: false,
    groups: { web: false, core: false, plugin: false, mcp: false },
  };
}

export function createDefaultConsents(): ConsentSettings {
  return { web: false, network: false, host: false, privateNetwork: false };
}

/** Canonical plain-object guard used by this module for persisted and external shapes. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function boundedToolList(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const name = boundedString(value, LLM_TOOL_NAME_MAX_LENGTH);
    if (name === undefined || seen.has(name)) continue;
    if (result.length >= LLM_TOOL_LIST_MAX_COUNT) break;
    seen.add(name);
    result.push(name);
  }
  return result.sort();
}

function normalizeSourceGrant(value: unknown): ToolSourceGrant | undefined {
  if (!isRecord(value) || value.enabled !== true) return undefined;
  const grant: ToolSourceGrant = { enabled: true };
  const allowedTools = boundedToolList(value.allowedTools);
  const deniedTools = boundedToolList(value.deniedTools);
  if (allowedTools !== undefined) grant.allowedTools = allowedTools;
  if (deniedTools !== undefined) grant.deniedTools = deniedTools;
  return grant;
}

function normalizeSourceGrantMap(value: unknown): Record<string, ToolSourceGrant> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.keys(value)
    .filter((key) => !SAFE_KEY_REJECT.has(key))
    .sort()
    .slice(0, MAX_GRANT_SOURCES);
  const result: Record<string, ToolSourceGrant> = {};
  for (const key of entries) {
    const id = boundedString(key, LLM_ID_MAX_LENGTH);
    if (id === undefined) continue;
    const grant = normalizeSourceGrant(value[key]);
    if (grant !== undefined) result[id] = grant;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function normalizeCoreTools(value: unknown): ToolGrants['coreTools'] {
  // An absent limit permits scoped tutor tools. An explicit empty list must deny them.
  if (typeof value === 'boolean') return value;
  return boundedToolList(value);
}

function normalizeHarnessTier(value: unknown): HarnessPermissionTier | undefined {
  if (value === 'workspace' || value === 'host') return value;
  return undefined;
}

export function normalizeToolGrants(value: ToolGrants | undefined): ToolGrants {
  if (!value || !isRecord(value)) return {};
  const result: ToolGrants = {};
  if (value.web === true) result.web = true;
  if (value.network === true) result.network = true;
  const mcpServers = normalizeSourceGrantMap(value.mcpServers);
  if (mcpServers !== undefined) result.mcpServers = mcpServers;
  const coreTools = normalizeCoreTools(value.coreTools);
  if (coreTools !== undefined) result.coreTools = coreTools;
  const pluginTools = normalizeSourceGrantMap(value.pluginTools);
  if (pluginTools !== undefined) result.pluginTools = pluginTools;
  const harnessTier = normalizeHarnessTier(value.harnessTier);
  if (harnessTier !== undefined) result.harnessTier = harnessTier;
  if (value.hostConsent === true) result.hostConsent = true;
  else if (value.hostConsent === false && result.harnessTier === 'host') {
    result.hostConsent = false;
  }
  return result;
}

export function isMcpToolAllowed(grant: ToolSourceGrant | undefined, toolName: string): boolean {
  if (!grant || grant.enabled !== true) return false;
  if (grant.deniedTools?.includes(toolName)) return false;
  if (grant.allowedTools === undefined) return true;
  return grant.allowedTools.includes(toolName);
}

export function isPluginToolAllowed(
  grants: ToolGrants,
  pluginId: string,
  toolName: string,
): boolean {
  return isMcpToolAllowed(grants.pluginTools?.[pluginId], toolName);
}

export function isCoreToolAllowed(grants: ToolGrants, toolName: string): boolean {
  if (grants.coreTools === true) return true;
  return Array.isArray(grants.coreTools) && grants.coreTools.includes(toolName);
}

export function hasAnyToolGrant(grants: ToolGrants): boolean {
  if (grants.web === true || grants.network === true) return true;
  if (grants.mcpServers !== undefined && Object.keys(grants.mcpServers).length > 0) return true;
  if (grants.coreTools === true) return true;
  if (Array.isArray(grants.coreTools) && grants.coreTools.length > 0) return true;
  if (grants.pluginTools !== undefined && Object.keys(grants.pluginTools).length > 0) return true;
  return grants.harnessTier === 'workspace' || grants.harnessTier === 'host';
}

export function requestedRequiresTools(requested: TaskToolRequirements | undefined): boolean {
  if (!requested) return false;
  if (requested.web === true || requested.network === true) return true;
  if ((requested.mcpServers?.length ?? 0) > 0) return true;
  if ((requested.coreTools?.length ?? 0) > 0) return true;
  if ((requested.pluginTools?.length ?? 0) > 0) return true;
  return requested.harnessTier !== undefined && requested.harnessTier !== 'no_tools';
}

function failure(
  reason: GrantDenyReason,
  message: string,
  code: GrantFailureCode = 'unauthorized',
): GrantFailure {
  return { ok: false, code, reason, message };
}

function sourceGrantAllowed(source: ToolSourceGrant): boolean {
  if (source.enabled !== true) return false;
  return source.allowedTools === undefined || source.allowedTools.length > 0;
}

function intersectAllowedTools(
  base: string[] | undefined,
  cap: string[] | undefined,
): string[] | undefined {
  if (base === undefined) return cap;
  if (cap === undefined) return base;
  return base.filter((name) => cap.includes(name));
}

function intersectSourceGrants(
  base: ToolSourceGrant,
  cap: ToolSourceGrant,
): ToolSourceGrant | undefined {
  if (!sourceGrantAllowed(base) || !sourceGrantAllowed(cap)) return undefined;
  const allowed = intersectAllowedTools(base.allowedTools, cap.allowedTools);
  if (allowed !== undefined && allowed.length === 0) return undefined;
  const deniedSet = new Set<string>([...(base.deniedTools ?? []), ...(cap.deniedTools ?? [])]);
  const deniedTools = deniedSet.size === 0 ? undefined : Array.from(deniedSet).sort();
  const grant: ToolSourceGrant = { enabled: true };
  if (allowed !== undefined) grant.allowedTools = [...allowed].sort();
  if (deniedTools !== undefined) grant.deniedTools = deniedTools;
  return grant;
}

function intersectSourceGrantMaps(
  base: Record<string, ToolSourceGrant> | undefined,
  cap: Record<string, ToolSourceGrant> | undefined,
): Record<string, ToolSourceGrant> | undefined {
  if (!base || !cap) return undefined;
  const result: Record<string, ToolSourceGrant> = {};
  for (const key of Object.keys(base).sort()) {
    const capGrant = cap[key];
    const baseGrant = base[key];
    if (!capGrant || !baseGrant) continue;
    const intersected = intersectSourceGrants(baseGrant, capGrant);
    if (intersected !== undefined) result[key] = intersected;
  }
  return Object.keys(result).length === 0 ? undefined : result;
}

function intersectCoreTools(
  base: ToolGrants['coreTools'],
  cap: ToolGrants['coreTools'],
): ToolGrants['coreTools'] {
  if (base === undefined || cap === undefined) return undefined;
  if (base === false || cap === false) return false;
  if (base === true) return cap;
  if (cap === true) return base;
  return base.filter((name) => cap.includes(name));
}

/** Intersects two grant sets; the result never widens either side. */
export function intersectToolGrants(baseValue: ToolGrants, capValue: ToolGrants): ToolGrants {
  const base = normalizeToolGrants(baseValue);
  const cap = normalizeToolGrants(capValue);
  const result: ToolGrants = {};
  if (base.web === true && cap.web === true) result.web = true;
  if (base.network === true && cap.network === true) result.network = true;
  const mcpServers = intersectSourceGrantMaps(base.mcpServers, cap.mcpServers);
  if (mcpServers !== undefined) result.mcpServers = mcpServers;
  const coreTools = intersectCoreTools(base.coreTools, cap.coreTools);
  if (coreTools !== undefined) result.coreTools = coreTools;
  const pluginTools = intersectSourceGrantMaps(base.pluginTools, cap.pluginTools);
  if (pluginTools !== undefined) result.pluginTools = pluginTools;
  const baseTier = base.harnessTier ?? 'no_tools';
  const capTier = cap.harnessTier ?? 'no_tools';
  const tier = HARNESS_TIER_RANK[baseTier] <= HARNESS_TIER_RANK[capTier] ? baseTier : capTier;
  if (tier !== 'no_tools') result.harnessTier = tier;
  if (tier === 'host') {
    if (base.hostConsent === false || cap.hostConsent === false) result.hostConsent = false;
    else if (base.hostConsent === true && cap.hostConsent === true) result.hostConsent = true;
  }
  return result;
}

function gateDenial(denials: GrantDenial[], reason: GrantDenyReason, message: string): void {
  if (!denials.some((entry) => entry.reason === reason)) denials.push({ reason, message });
}

/**
 * Applies daemon-wide switches, tool group flags and explicit consents. Sources whose group or
 * consent is missing are dropped and the reason is reported alongside.
 */
function gateWebAndNetwork(
  source: ToolGrants,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
  result: ToolGrants,
  denials: GrantDenial[],
): void {
  if (source.web === true) {
    if (!groups.groups.web) {
      gateDenial(
        denials,
        'tool_group_disabled',
        'The web tool group is disabled in daemon settings',
      );
    } else if (consents.web) {
      result.web = true;
    } else {
      gateDenial(denials, 'web_consent', 'Web tools require explicit web consent');
    }
  }
  if (source.network === true) {
    if (consents.network) result.network = true;
    else gateDenial(denials, 'network_consent', 'Network access requires explicit network consent');
  }
}

function gateGroupedSources(
  source: ToolGrants,
  groups: ToolGroupsSettings,
  result: ToolGrants,
  denials: GrantDenial[],
): void {
  const checks: Array<{
    value:
      ToolGrants[keyof Pick<ToolGrants, 'mcpServers' | 'coreTools' | 'pluginTools'>] | undefined;
    group: ToolGroup;
    assign: (grants: ToolGrants) => void;
  }> = [
    {
      value: source.mcpServers,
      group: 'mcp',
      assign: (grants) => {
        if (source.mcpServers !== undefined) grants.mcpServers = source.mcpServers;
      },
    },
    {
      value: source.coreTools,
      group: 'core',
      assign: (grants) => {
        if (source.coreTools !== undefined) grants.coreTools = source.coreTools;
      },
    },
    {
      value: source.pluginTools,
      group: 'plugin',
      assign: (grants) => {
        if (source.pluginTools !== undefined) grants.pluginTools = source.pluginTools;
      },
    },
  ];
  for (const check of checks) {
    if (check.value === undefined) continue;
    if (groups.groups[check.group]) check.assign(result);
    else {
      gateDenial(
        denials,
        'tool_group_disabled',
        `The ${check.group} tool group is disabled in daemon settings`,
      );
    }
  }
}

function gateHarnessTier(
  source: ToolGrants,
  consents: ConsentSettings,
  result: ToolGrants,
  denials: GrantDenial[],
): void {
  if (source.harnessTier === 'workspace') {
    result.harnessTier = 'workspace';
    return;
  }
  if (source.harnessTier !== 'host') return;
  if (consents.host && source.hostConsent !== false) {
    result.harnessTier = 'host';
    result.hostConsent = true;
    return;
  }
  gateDenial(denials, 'host_consent', 'Host harness access requires explicit host consent');
}

/**
 * Applies daemon-wide switches, tool group flags and explicit consents. Sources whose group or
 * consent is missing are dropped and the reason is reported alongside.
 */
export function gateToolGrants(
  value: ToolGrants | undefined,
  groups: ToolGroupsSettings,
  consents: ConsentSettings,
): GatedGrants {
  const denials: GrantDenial[] = [];
  if (!groups.enabled) {
    gateDenial(denials, 'tools_disabled', 'Tools are disabled in daemon settings');
    return { grants: {}, denials };
  }
  const source = normalizeToolGrants(value);
  const result: ToolGrants = {};
  gateWebAndNetwork(source, groups, consents, result, denials);
  gateGroupedSources(source, groups, result, denials);
  gateHarnessTier(source, consents, result, denials);
  return { grants: result, denials };
}

function denialForGated(
  gated: GatedGrants,
  reasons: readonly GrantDenyReason[],
  fallback: GrantDenyReason,
): GrantFailure {
  for (const reason of reasons) {
    const denial = gated.denials.find((entry) => entry.reason === reason);
    if (denial !== undefined) return failure(denial.reason, denial.message);
  }
  return failure(fallback, 'Requested tool grant is not available on this route');
}

function coreDenial(gated: GatedGrants): GrantFailure {
  return denialForGated(gated, ['tool_group_disabled', 'tools_disabled'], 'core_not_granted');
}

function mcpDenial(gated: GatedGrants): GrantFailure {
  return denialForGated(gated, ['tool_group_disabled', 'tools_disabled'], 'mcp_not_granted');
}

function pluginDenial(gated: GatedGrants): GrantFailure {
  return denialForGated(gated, ['tool_group_disabled', 'tools_disabled'], 'plugin_not_granted');
}

function narrowWeb(
  route: ToolGrants,
  requested: boolean | undefined,
  gated: GatedGrants,
): { ok: true; value: boolean | undefined } | GrantFailure {
  if (requested === undefined) return { ok: true, value: route.web };
  if (!requested) return { ok: true, value: undefined };
  if (route.web === true) return { ok: true, value: true };
  return denialForGated(
    gated,
    ['web_consent', 'tool_group_disabled', 'tools_disabled'],
    'web_not_granted',
  );
}

function narrowNetwork(
  route: ToolGrants,
  requested: boolean | undefined,
  gated: GatedGrants,
): { ok: true; value: boolean | undefined } | GrantFailure {
  if (requested === undefined) return { ok: true, value: route.network };
  if (!requested) return { ok: true, value: undefined };
  if (route.network === true) return { ok: true, value: true };
  return denialForGated(gated, ['network_consent', 'tools_disabled'], 'network_not_granted');
}

function narrowMcpServers(
  route: ToolGrants,
  requestedServers: readonly string[] | undefined,
  gated: GatedGrants,
): { ok: true; value: Record<string, ToolSourceGrant> | undefined } | GrantFailure {
  if (requestedServers === undefined) return { ok: true, value: route.mcpServers };
  const result: Record<string, ToolSourceGrant> = {};
  for (const server of requestedServers) {
    const grant = route.mcpServers?.[server];
    if (grant === undefined) return mcpDenial(gated);
    result[server] = { ...grant };
  }
  return { ok: true, value: Object.keys(result).length === 0 ? undefined : result };
}

function narrowCoreTools(
  route: ToolGrants,
  requestedTools: readonly string[] | undefined,
  gated: GatedGrants,
): { ok: true; value: ToolGrants['coreTools'] } | GrantFailure {
  if (requestedTools === undefined) return { ok: true, value: route.coreTools };
  if (requestedTools.length === 0) return { ok: true, value: undefined };
  if (route.coreTools === undefined) return coreDenial(gated);
  if (route.coreTools === true) return { ok: true, value: [...requestedTools] };
  if (!Array.isArray(route.coreTools)) return coreDenial(gated);
  for (const tool of requestedTools) {
    if (!route.coreTools.includes(tool)) return coreDenial(gated);
  }
  return { ok: true, value: [...requestedTools] };
}

function mergeNarrowedPluginTool(
  result: Record<string, ToolSourceGrant>,
  pluginId: string,
  toolName: string,
  original: ToolSourceGrant,
): void {
  const existing = result[pluginId];
  if (existing === undefined) {
    result[pluginId] = {
      enabled: true,
      allowedTools: [toolName],
      ...(original.deniedTools !== undefined ? { deniedTools: [...original.deniedTools] } : {}),
    };
    return;
  }
  if (existing.allowedTools === undefined) return;
  if (!existing.allowedTools.includes(toolName)) {
    existing.allowedTools = [...existing.allowedTools, toolName].sort();
  }
}

function addNarrowedPluginEntry(
  result: Record<string, ToolSourceGrant>,
  granted: Record<string, ToolSourceGrant>,
  entry: string,
): boolean {
  const pluginGrant = granted[entry];
  if (pluginGrant !== undefined) {
    result[entry] = { ...pluginGrant };
    return true;
  }
  let matched = false;
  for (const [pluginId, grant] of Object.entries(granted)) {
    if (!isMcpToolAllowed(grant, entry)) continue;
    matched = true;
    mergeNarrowedPluginTool(result, pluginId, entry, grant);
  }
  return matched;
}

function narrowPluginTools(
  route: ToolGrants,
  requestedTools: readonly string[] | undefined,
  gated: GatedGrants,
): { ok: true; value: Record<string, ToolSourceGrant> | undefined } | GrantFailure {
  if (requestedTools === undefined) return { ok: true, value: route.pluginTools };
  if (requestedTools.length === 0) return { ok: true, value: undefined };
  const granted = route.pluginTools;
  if (granted === undefined) return pluginDenial(gated);
  const result: Record<string, ToolSourceGrant> = {};
  for (const entry of requestedTools) {
    if (!addNarrowedPluginEntry(result, granted, entry)) return pluginDenial(gated);
  }
  return { ok: true, value: Object.keys(result).length === 0 ? undefined : result };
}

function narrowHarnessTier(
  route: ToolGrants,
  requestedTier: HarnessPermissionTier | undefined,
  gated: GatedGrants,
): { ok: true; value: HarnessPermissionTier | undefined } | GrantFailure {
  const grantedTier = route.harnessTier ?? 'no_tools';
  if (requestedTier === undefined) {
    return { ok: true, value: grantedTier === 'no_tools' ? undefined : grantedTier };
  }
  if (!HARNESS_PERMISSION_TIERS.includes(requestedTier)) {
    return failure(
      'harness_tier_not_granted',
      'Unknown harness permission tier',
      'invalid_request',
    );
  }
  if (HARNESS_TIER_RANK[requestedTier] > HARNESS_TIER_RANK[grantedTier]) {
    if (requestedTier === 'host') {
      const hostDenial = gated.denials.find((entry) => entry.reason === 'host_consent');
      if (hostDenial !== undefined) return failure(hostDenial.reason, hostDenial.message);
    }
    return failure(
      'harness_tier_not_granted',
      'Requested harness tier is not granted on this route',
    );
  }
  return { ok: true, value: requestedTier === 'no_tools' ? undefined : requestedTier };
}

function narrowRequestedGrants(
  route: ToolGrants,
  requested: TaskToolRequirements | undefined,
  gated: GatedGrants,
): GrantResolution {
  const web = narrowWeb(route, requested?.web, gated);
  if (!web.ok) return web;
  const network = narrowNetwork(route, requested?.network, gated);
  if (!network.ok) return network;
  const mcpServers = narrowMcpServers(route, requested?.mcpServers, gated);
  if (!mcpServers.ok) return mcpServers;
  const coreTools = narrowCoreTools(route, requested?.coreTools, gated);
  if (!coreTools.ok) return coreTools;
  const pluginTools = narrowPluginTools(route, requested?.pluginTools, gated);
  if (!pluginTools.ok) return pluginTools;
  const harnessTier = narrowHarnessTier(route, requested?.harnessTier, gated);
  if (!harnessTier.ok) return harnessTier;

  const effective: ToolGrants = {};
  if (web.value === true) effective.web = true;
  if (network.value === true) effective.network = true;
  if (mcpServers.value !== undefined) effective.mcpServers = mcpServers.value;
  if (coreTools.value !== undefined) effective.coreTools = coreTools.value;
  if (pluginTools.value !== undefined) effective.pluginTools = pluginTools.value;
  if (harnessTier.value !== undefined) effective.harnessTier = harnessTier.value;
  if (harnessTier.value === 'host') effective.hostConsent = true;
  return { ok: true, effective: normalizeToolGrants(effective) };
}

/**
 * Resolves the effective task grants: daemon gate, stored task cap, requested subset boundary,
 * and caller llm.generate/llm.tools checks. Never widens route grants.
 */
export function resolveTaskGrants(input: ResolveTaskGrantsInput): GrantResolution {
  if (input.callerGrants !== undefined && !input.callerGrants.includes('llm.generate')) {
    return failure('caller_generate_denied', 'Caller is not granted llm.generate');
  }
  if (input.toolFree === true) return { ok: true, effective: {} };
  const gated = gateToolGrants(input.routeGrants, input.groups, input.consents);
  const capped =
    input.taskGrantsCap === undefined
      ? gated
      : {
          grants: intersectToolGrants(gated.grants, input.taskGrantsCap),
          denials: gated.denials,
        };
  const narrowed = narrowRequestedGrants(capped.grants, input.requested, capped);
  if (!narrowed.ok) return narrowed;
  const requested = input.requested;
  const toolsInUse =
    input.toolsRequired === true ||
    requestedRequiresTools(requested) ||
    hasAnyToolGrant(narrowed.effective);
  if (toolsInUse && input.callerGrants !== undefined && !input.callerGrants.includes('llm.tools')) {
    return failure('caller_tools_denied', 'Caller is not granted llm.tools');
  }
  return narrowed;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface PersistedGrantState {
  version: 1;
  callers: Record<string, CallerGrant[]>;
  groups: ToolGroupsSettings;
  consents: ConsentSettings;
  routes: Record<string, ToolGrants>;
  tasks: Record<string, ToolGrants>;
  updatedAt?: string;
}

export interface GrantStateStore {
  load(): Promise<PersistedGrantState | undefined>;
  save(state: PersistedGrantState): Promise<void>;
}

export interface TaskBindingInput {
  taskId: string;
  callerId: string;
  routeKey?: string | undefined;
  requested?: TaskToolRequirements | undefined;
  usesTools: boolean;
  toolFree?: boolean | undefined;
}

export interface TaskBinding {
  taskId: string;
  callerId: string;
  routeKey?: string;
  requested?: TaskToolRequirements;
  usesTools: boolean;
  toolFree?: boolean;
  effectiveKey: string;
  effective?: ToolGrants;
}

export type GrantRevokeReason =
  | 'caller_grant_revoked'
  | 'route_grant_changed'
  | 'task_grant_changed'
  | 'tools_disabled'
  | 'tool_group_disabled'
  | 'consent_revoked';

export interface GrantRevocation {
  reason: GrantRevokeReason;
  taskIds: string[];
  callerId?: string;
  routeKey?: string;
  group?: ToolGroup;
  grant?: CallerGrant;
  consent?: ConsentName;
  at: string;
}

export interface GrantStoreOptions {
  dataDir?: string | undefined;
  store?: GrantStateStore | undefined;
  clock?: (() => number) | undefined;
  onError?: ((error: unknown) => void) | undefined;
  maxCallers?: number | undefined;
  maxRoutes?: number | undefined;
  maxTasks?: number | undefined;
  maxBindings?: number | undefined;
  /** Test seam for atomic write collisions. */
  tmpSuffix?: (() => string) | undefined;
}

function createFileGrantStateStore(options: GrantStoreOptions): GrantStateStore {
  let writeCounter = 0;
  const filePath = join(String(options.dataDir), 'llm', 'grants.json');
  const suffix = options.tmpSuffix ?? (() => `${process.pid}-${writeCounter++}`);
  const report = (error: unknown): void => {
    if (options.onError) options.onError(error);
  };
  return {
    async load() {
      try {
        const content = await readFile(filePath, 'utf8');
        return JSON.parse(content) as PersistedGrantState;
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async save(state) {
      const directory = dirname(filePath);
      const tempPath = `${filePath}.${suffix()}.tmp`;
      await mkdir(directory, { recursive: true, mode: 0o700 });
      try {
        await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
        await rename(tempPath, filePath);
      } catch (error) {
        try {
          await unlink(tempPath);
        } catch (cleanupError) {
          if (!(isRecord(cleanupError) && cleanupError.code === 'ENOENT')) report(cleanupError);
        }
        throw error;
      }
    },
  };
}

function validateCallerGrants(value: unknown): CallerGrant[] {
  if (!Array.isArray(value)) return [];
  const result: CallerGrant[] = [];
  for (const grant of value) {
    if (
      typeof grant === 'string' &&
      CALLER_GRANT_SET.has(grant) &&
      !result.includes(grant as CallerGrant)
    ) {
      result.push(grant as CallerGrant);
    }
  }
  return result;
}

function validateGroups(value: unknown): ToolGroupsSettings {
  if (!isRecord(value) || !isRecord(value.groups)) return createDefaultToolGroups();
  const groups = value.groups;
  return {
    enabled: value.enabled === true,
    groups: {
      web: groups.web === true,
      core: groups.core === true,
      plugin: groups.plugin === true,
      mcp: groups.mcp === true,
    },
  };
}

function validateConsents(value: unknown): ConsentSettings {
  if (!isRecord(value)) return createDefaultConsents();
  const defaults = createDefaultConsents();
  return {
    web: typeof value.web === 'boolean' ? value.web : defaults.web,
    network: typeof value.network === 'boolean' ? value.network : defaults.network,
    host: typeof value.host === 'boolean' ? value.host : defaults.host,
    privateNetwork:
      typeof value.privateNetwork === 'boolean' ? value.privateNetwork : defaults.privateNetwork,
  };
}

function parseCallers(value: unknown, maxCallers: number): Map<string, CallerGrant[]> {
  const callers = new Map<string, CallerGrant[]>();
  if (!isRecord(value)) return callers;
  for (const callerId of Object.keys(value).slice(0, maxCallers)) {
    if (SAFE_KEY_REJECT.has(callerId)) continue;
    const id = boundedString(callerId, LLM_CALLER_ID_MAX_LENGTH);
    if (id === undefined) continue;
    callers.set(id, validateCallerGrants(value[callerId]));
  }
  return callers;
}

function parseGrantMap(value: unknown, maxEntries: number): Map<string, ToolGrants> {
  const result = new Map<string, ToolGrants>();
  for (const [key, grants] of Object.entries(validateGrantsMap(value))) {
    if (result.size >= maxEntries) break;
    result.set(key, grants);
  }
  return result;
}

function replaceMap<K, V>(target: Map<K, V>, source: Map<K, V>): void {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

function validateGrantsMap(value: unknown): Record<string, ToolGrants> {
  if (!isRecord(value)) return {};
  const result: Record<string, ToolGrants> = {};
  for (const key of Object.keys(value).slice(0, MAX_TASK_GRANTS)) {
    if (SAFE_KEY_REJECT.has(key)) continue;
    const id = boundedString(key, LLM_ID_MAX_LENGTH);
    if (id === undefined) continue;
    result[id] = normalizeToolGrants(value[key] as ToolGrants);
  }
  return result;
}

function grantsEqual(left: ToolGrants | undefined, right: ToolGrants | undefined): boolean {
  return JSON.stringify(normalizeToolGrants(left)) === JSON.stringify(normalizeToolGrants(right));
}

export class GrantStore {
  private readonly store: GrantStateStore | undefined;
  private readonly clock: () => number;
  private readonly reportError: (error: unknown) => void;
  private readonly maxCallers: number;
  private readonly maxRoutes: number;
  private readonly maxTasks: number;
  private readonly maxBindings: number;
  private readonly callers = new Map<string, CallerGrant[]>();
  private readonly routes = new Map<string, ToolGrants>();
  private readonly tasks = new Map<string, ToolGrants>();
  private readonly bindings = new Map<string, TaskBinding>();
  private readonly revocationListeners = new Set<(event: GrantRevocation) => void>();
  private groups: ToolGroupsSettings = createDefaultToolGroups();
  private consents: ConsentSettings = createDefaultConsents();
  private dirty = false;

  constructor(options: GrantStoreOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.reportError =
      options.onError ??
      ((error) => {
        // No injected reporter: surface cleanup/revocation listener failures on stderr, never silence.
        process.stderr.write(`[ophinion/daemon] grant store failure: ${String(error)}\n`);
      });
    this.maxCallers = options.maxCallers ?? MAX_CALLERS;
    this.maxRoutes = options.maxRoutes ?? MAX_ROUTE_GRANTS;
    this.maxTasks = options.maxTasks ?? MAX_TASK_GRANTS;
    this.maxBindings = options.maxBindings ?? MAX_TASK_BINDINGS;
    if (options.store !== undefined) this.store = options.store;
    else if (options.dataDir !== undefined) this.store = createFileGrantStateStore(options);
    else this.store = undefined;
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  // --- caller grants -------------------------------------------------------

  getCallerGrants(callerId: string): CallerGrant[] {
    return [...(this.callers.get(callerId) ?? [])];
  }

  hasCallerGrant(callerId: string, grant: CallerGrant): boolean {
    return this.callers.get(callerId)?.includes(grant) ?? false;
  }

  setCallerGrants(callerId: string, grants: readonly CallerGrant[]): void {
    this.assertId(callerId, LLM_CALLER_ID_MAX_LENGTH, 'caller id');
    if (!this.callers.has(callerId) && this.callers.size >= this.maxCallers) {
      throw new GrantStoreError('too_large', 'Caller grant table is full');
    }
    const next = validateCallerGrants(grants);
    const previous = this.callers.get(callerId) ?? [];
    const removed = previous.filter((grant) => !next.includes(grant));
    this.callers.set(callerId, next);
    this.dirty = true;
    if (removed.length > 0) {
      for (const grant of removed) {
        this.reconcile('caller_grant_revoked', { callerId, grant });
      }
    }
  }

  grantCaller(callerId: string, grant: CallerGrant): void {
    if (!CALLER_GRANT_SET.has(grant)) {
      throw new GrantStoreError('invalid_request', `Unknown caller grant: ${String(grant)}`);
    }
    const next = [...this.getCallerGrants(callerId), grant];
    this.setCallerGrants(callerId, next);
  }

  revokeCallerGrant(callerId: string, grant: CallerGrant): void {
    const previous = this.getCallerGrants(callerId);
    if (!previous.includes(grant)) return;
    this.setCallerGrants(
      callerId,
      previous.filter((entry) => entry !== grant),
    );
  }

  removeCaller(callerId: string): void {
    const previous = this.callers.get(callerId);
    if (previous === undefined) return;
    this.callers.delete(callerId);
    this.dirty = true;
    for (const grant of previous) {
      this.reconcile('caller_grant_revoked', { callerId, grant });
    }
  }

  // --- daemon tool settings and consents -----------------------------------

  getToolGroups(): ToolGroupsSettings {
    return {
      enabled: this.groups.enabled,
      groups: { ...this.groups.groups },
    };
  }

  setToolsEnabled(enabled: boolean): void {
    if (this.groups.enabled === enabled) return;
    this.groups = { ...this.groups, enabled };
    this.dirty = true;
    if (!enabled) this.reconcile('tools_disabled', {});
  }

  setToolGroup(group: ToolGroup, enabled: boolean): void {
    if (!TOOL_GROUPS.includes(group)) {
      throw new GrantStoreError('invalid_request', `Unknown tool group: ${String(group)}`);
    }
    if (this.groups.groups[group] === enabled) return;
    this.groups = {
      enabled: this.groups.enabled,
      groups: { ...this.groups.groups, [group]: enabled },
    };
    this.dirty = true;
    if (!enabled) this.reconcile('tool_group_disabled', { group });
  }

  getConsents(): ConsentSettings {
    return { ...this.consents };
  }

  setConsent(consent: ConsentName, enabled: boolean): void {
    if (!(consent in this.consents)) {
      throw new GrantStoreError('invalid_request', `Unknown consent: ${String(consent)}`);
    }
    if (this.consents[consent] === enabled) return;
    this.consents = { ...this.consents, [consent]: enabled };
    this.dirty = true;
    if (!enabled && consent === 'privateNetwork') {
      this.revokePrivateNetworkTasks(consent);
      return;
    }
    if (!enabled) this.reconcile('consent_revoked', { consent });
  }

  private revokePrivateNetworkTasks(consent: ConsentName): void {
    const affected: string[] = [];
    for (const binding of [...this.bindings.values()]) {
      if (binding.effective?.web === true) {
        affected.push(binding.taskId);
        this.bindings.delete(binding.taskId);
      }
    }
    if (affected.length === 0) return;
    const event: GrantRevocation = {
      reason: 'consent_revoked',
      taskIds: affected,
      consent,
      at: new Date(this.clock()).toISOString(),
    };
    for (const listener of [...this.revocationListeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  setConsents(patch: Partial<ConsentSettings>): void {
    for (const key of Object.keys(patch) as ConsentName[]) {
      if (!(key in this.consents)) {
        throw new GrantStoreError('invalid_request', `Unknown consent: ${String(key)}`);
      }
    }
    for (const key of Object.keys(patch) as ConsentName[]) {
      const value = patch[key];
      if (value !== undefined) this.setConsent(key, value);
    }
  }

  // --- route and task grants -----------------------------------------------

  getRouteGrants(routeKey: string): ToolGrants {
    return normalizeToolGrants(this.routes.get(routeKey));
  }

  setRouteGrants(routeKey: string, grants: ToolGrants): void {
    this.assertId(routeKey, LLM_ID_MAX_LENGTH, 'route key');
    if (!this.routes.has(routeKey) && this.routes.size >= this.maxRoutes) {
      throw new GrantStoreError('too_large', 'Route grant table is full');
    }
    const next = normalizeToolGrants(grants);
    const previous = this.routes.get(routeKey);
    if (grantsEqual(previous, next)) return;
    this.routes.set(routeKey, next);
    this.dirty = true;
    this.reconcile('route_grant_changed', { routeKey });
  }

  removeRouteGrants(routeKey: string): void {
    if (!this.routes.has(routeKey)) return;
    this.routes.delete(routeKey);
    this.dirty = true;
    this.reconcile('route_grant_changed', { routeKey });
  }

  getTaskGrants(taskId: string): ToolGrants {
    return normalizeToolGrants(this.tasks.get(taskId));
  }

  setTaskGrants(taskId: string, grants: ToolGrants): void {
    this.assertId(taskId, LLM_ID_MAX_LENGTH, 'task id');
    if (!this.tasks.has(taskId) && this.tasks.size >= this.maxTasks) {
      throw new GrantStoreError('too_large', 'Task grant table is full');
    }
    const next = normalizeToolGrants(grants);
    if (grantsEqual(this.tasks.get(taskId), next)) return;
    this.tasks.set(taskId, next);
    this.dirty = true;
    this.reconcile('task_grant_changed', {});
  }

  removeTaskGrants(taskId: string): void {
    if (!this.tasks.has(taskId)) return;
    this.tasks.delete(taskId);
    this.dirty = true;
    this.reconcile('task_grant_changed', {});
  }

  resolveForTask(input: {
    callerId: string;
    routeKey?: string | undefined;
    taskId?: string | undefined;
    requested?: TaskToolRequirements | undefined;
    usesTools?: boolean | undefined;
    toolFree?: boolean | undefined;
  }): GrantResolution {
    const routeGrants = input.routeKey === undefined ? {} : this.getRouteGrants(input.routeKey);
    const taskGrantsCap = input.taskId === undefined ? undefined : this.tasks.get(input.taskId);
    return resolveTaskGrants({
      routeGrants,
      taskGrantsCap,
      requested: input.requested,
      groups: this.groups,
      consents: this.consents,
      callerGrants: this.getCallerGrants(input.callerId),
      toolsRequired: input.usesTools,
      toolFree: input.toolFree,
    });
  }

  // --- active task bindings and revocation ---------------------------------

  bindTask(input: TaskBindingInput): GrantResolution {
    this.assertId(input.taskId, LLM_ID_MAX_LENGTH, 'task id');
    if (!this.bindings.has(input.taskId) && this.bindings.size >= this.maxBindings) {
      return failure('request_exceeds_grant', 'Too many active task bindings', 'invalid_request');
    }
    const resolution = this.resolveForTask({
      callerId: input.callerId,
      routeKey: input.routeKey,
      taskId: input.taskId,
      requested: input.requested,
      usesTools: input.usesTools,
      toolFree: input.toolFree,
    });
    this.bindings.set(input.taskId, {
      ...input,
      effectiveKey: bindingKey(resolution),
      ...(resolution.ok ? { effective: resolution.effective } : {}),
    });
    return resolution;
  }

  unbindTask(taskId: string): void {
    this.bindings.delete(taskId);
    this.tasks.delete(taskId);
  }

  getActiveTaskIds(): string[] {
    return [...this.bindings.keys()];
  }

  onRevocation(listener: (event: GrantRevocation) => void): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  // --- persistence ---------------------------------------------------------

  async load(): Promise<void> {
    if (this.store === undefined) return;
    const loaded = await this.store.load();
    if (loaded === undefined) return;
    if (!isRecord(loaded) || loaded.version !== 1) {
      throw new GrantStoreError('invalid_request', 'Unsupported grant state file');
    }
    replaceMap(this.callers, parseCallers(loaded.callers, this.maxCallers));
    this.groups = validateGroups(loaded.groups);
    this.consents = validateConsents(loaded.consents);
    replaceMap(this.routes, parseGrantMap(loaded.routes, this.maxRoutes));
    replaceMap(this.tasks, parseGrantMap(loaded.tasks, this.maxTasks));
    this.dirty = false;
    this.reconcile('route_grant_changed', {});
  }

  async reload(): Promise<void> {
    await this.load();
  }

  async flush(): Promise<void> {
    if (this.store === undefined) {
      this.dirty = false;
      return;
    }
    try {
      await this.store.save(this.serialize());
      this.dirty = false;
    } catch (error) {
      this.reportError(error);
      throw error;
    }
  }

  serialize(): PersistedGrantState {
    const callers: Record<string, CallerGrant[]> = {};
    for (const key of [...this.callers.keys()].sort()) {
      callers[key] = this.getCallerGrants(key);
    }
    const routes: Record<string, ToolGrants> = {};
    for (const key of [...this.routes.keys()].sort()) {
      routes[key] = normalizeToolGrants(this.routes.get(key));
    }
    const tasks: Record<string, ToolGrants> = {};
    for (const key of [...this.tasks.keys()].sort()) {
      tasks[key] = normalizeToolGrants(this.tasks.get(key));
    }
    return {
      version: 1,
      callers,
      groups: this.getToolGroups(),
      consents: this.getConsents(),
      routes,
      tasks,
      updatedAt: new Date(this.clock()).toISOString(),
    };
  }

  // --- internals -----------------------------------------------------------

  private assertId(value: string, maxLength: number, label: string): void {
    const trimmed = boundedString(value, maxLength);
    if (trimmed === undefined || trimmed !== value) {
      throw new GrantStoreError('invalid_request', `Invalid ${label}`);
    }
  }

  private currentBindingResolution(binding: TaskBinding): GrantResolution {
    const routeGrants = binding.routeKey === undefined ? {} : this.getRouteGrants(binding.routeKey);
    const taskGrantsCap = this.tasks.get(binding.taskId);
    return resolveTaskGrants({
      routeGrants,
      taskGrantsCap,
      requested: binding.requested,
      groups: this.groups,
      consents: this.consents,
      callerGrants: this.getCallerGrants(binding.callerId),
      toolsRequired: binding.usesTools,
      toolFree: binding.toolFree,
    });
  }

  private reconcile(
    reason: GrantRevokeReason,
    meta: Omit<GrantRevocation, 'reason' | 'taskIds' | 'at'>,
  ): void {
    const affected: string[] = [];
    for (const binding of [...this.bindings.values()]) {
      const next = this.currentBindingResolution(binding);
      const nextKey = bindingKey(next);
      if (nextKey === binding.effectiveKey) continue;
      if (
        next.ok &&
        binding.effective !== undefined &&
        grantsCover(next.effective, binding.effective)
      ) {
        binding.effectiveKey = nextKey;
        binding.effective = next.effective;
        continue;
      }
      affected.push(binding.taskId);
      this.bindings.delete(binding.taskId);
    }
    if (affected.length === 0) return;
    const event: GrantRevocation = {
      reason,
      taskIds: affected,
      at: new Date(this.clock()).toISOString(),
      ...(meta.callerId !== undefined ? { callerId: meta.callerId } : {}),
      ...(meta.routeKey !== undefined ? { routeKey: meta.routeKey } : {}),
      ...(meta.group !== undefined ? { group: meta.group } : {}),
      ...(meta.grant !== undefined ? { grant: meta.grant } : {}),
      ...(meta.consent !== undefined ? { consent: meta.consent } : {}),
    };
    for (const listener of [...this.revocationListeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }
}

function bindingKey(resolution: GrantResolution): string {
  return resolution.ok ? `ok:${JSON.stringify(resolution.effective)}` : `fail:${resolution.reason}`;
}

function allowedListCovers(
  supersetAllowed: string[] | undefined,
  subsetAllowed: string[] | undefined,
): boolean {
  if (supersetAllowed === undefined) return true;
  if (subsetAllowed === undefined) return false;
  return subsetAllowed.every((tool) => supersetAllowed.includes(tool));
}

function deniedListAllows(
  supersetDenied: string[] | undefined,
  subsetAllowed: string[] | undefined,
): boolean {
  if (supersetDenied === undefined) return true;
  if (subsetAllowed === undefined) return false;
  return subsetAllowed.every((tool) => !supersetDenied.includes(tool));
}

function sourceGrantCovers(
  superset: ToolSourceGrant | undefined,
  subset: ToolSourceGrant,
): boolean {
  if (superset === undefined || superset.enabled !== true) return false;
  if (!allowedListCovers(superset.allowedTools, subset.allowedTools)) return false;
  return deniedListAllows(superset.deniedTools, subset.allowedTools);
}

function sourceMapCovers(
  superset: Record<string, ToolSourceGrant> | undefined,
  subset: Record<string, ToolSourceGrant> | undefined,
): boolean {
  if (subset === undefined) return true;
  if (superset === undefined) return false;
  for (const [key, grant] of Object.entries(subset)) {
    if (!sourceGrantCovers(superset[key], grant)) return false;
  }
  return true;
}

function coreToolsCover(
  superset: ToolGrants['coreTools'],
  subset: ToolGrants['coreTools'],
): boolean {
  if (subset === undefined || subset === false || (Array.isArray(subset) && !subset.length))
    return true;
  if (superset === true) return true;
  if (subset === true || !Array.isArray(superset)) return false;
  return subset.every((tool) => superset.includes(tool));
}

function webNetworkCovers(a: ToolGrants, b: ToolGrants): boolean {
  if (b.web === true && a.web !== true) return false;
  if (b.network === true && a.network !== true) return false;
  return true;
}

function harnessTierCovers(a: ToolGrants, b: ToolGrants): boolean {
  const aTier = a.harnessTier ?? 'no_tools';
  const bTier = b.harnessTier ?? 'no_tools';
  if (HARNESS_TIER_RANK[aTier] < HARNESS_TIER_RANK[bTier]) return false;
  if (bTier === 'host' && b.hostConsent !== false && a.hostConsent === false) return false;
  return true;
}

/** True when `superset` grants at least every tool source and tier that `subset` grants. */
function grantsCover(superset: ToolGrants, subset: ToolGrants): boolean {
  const a = normalizeToolGrants(superset);
  const b = normalizeToolGrants(subset);
  if (!webNetworkCovers(a, b)) return false;
  if (!sourceMapCovers(a.mcpServers, b.mcpServers)) return false;
  if (!coreToolsCover(a.coreTools, b.coreTools)) return false;
  if (!sourceMapCovers(a.pluginTools, b.pluginTools)) return false;
  return harnessTierCovers(a, b);
}
