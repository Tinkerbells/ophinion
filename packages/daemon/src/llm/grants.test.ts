import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { TaskToolRequirements, ToolGrants, ToolGroupsSettings } from '@ophinion/protocol/llm';
import {
  createDefaultConsents,
  createDefaultToolGroups,
  EXERCISE_GENERATION_CALLER_ID,
  EXERCISE_GENERATION_PURPOSE,
  gateToolGrants,
  GrantStore,
  GrantStoreError,
  intersectToolGrants,
  isCoreToolAllowed,
  isMcpToolAllowed,
  isPluginToolAllowed,
  isToolFreeRequest,
  isTutorDiscoveryToolName,
  isTutorToolName,
  narrowTutorToolNames,
  resolveTaskGrants,
  TUTOR_DISCOVERY_TOOL_NAMES,
  TUTOR_TOOL_NAMES,
  type ConsentSettings,
  type GrantRevocation,
  type GrantStoreOptions,
} from './grants.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ophinion-grants-'));
  tempDirs.push(dir);
  return dir;
}

function enabledGroups(groups: Partial<ToolGroupsSettings['groups']> = {}): ToolGroupsSettings {
  return {
    enabled: true,
    groups: {
      web: groups.web ?? false,
      core: groups.core ?? false,
      plugin: groups.plugin ?? false,
      mcp: groups.mcp ?? false,
    },
  };
}

function allGroupsEnabled(): ToolGroupsSettings {
  return enabledGroups({ web: true, core: true, plugin: true, mcp: true });
}

function consents(patch: Partial<ConsentSettings> = {}): ConsentSettings {
  return {
    web: patch.web ?? false,
    network: patch.network ?? false,
    host: patch.host ?? false,
    privateNetwork: patch.privateNetwork ?? false,
  };
}

function routeGrants(patch: Partial<ToolGrants> = {}): ToolGrants {
  return { ...patch };
}

describe('grant defaults and gating', () => {
  test('tutor discovery tools require both names in the explicit route grant limit', () => {
    expect(isTutorToolName('ui.search')).toBe(true);
    expect(isTutorToolName('ui.describe')).toBe(true);
    expect(isTutorDiscoveryToolName('ui.search')).toBe(true);
    expect(isTutorDiscoveryToolName('learning.present')).toBe(false);

    const legacy = [...TUTOR_TOOL_NAMES];
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    expect(narrowTutorToolNames([true, undefined])).toEqual(legacy);
    expect(narrowTutorToolNames([true, true])).toEqual(legacy);
    expect(narrowTutorToolNames([extended, true])).toEqual(legacy);
    expect(narrowTutorToolNames([true, undefined, extended])).toEqual(legacy);
    expect(narrowTutorToolNames([true, [...TUTOR_TOOL_NAMES, 'ui.search']])).toEqual(legacy);
    expect(narrowTutorToolNames([true, [...TUTOR_TOOL_NAMES, 'ui.describe']])).toEqual(legacy);
    expect(narrowTutorToolNames([true, extended])).toEqual(extended);
  });

  test('tutor discovery tools honor root policy, task caps, provider exclusions and wire aliases', () => {
    const legacy = [...TUTOR_TOOL_NAMES];
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    expect(
      narrowTutorToolNames([
        ['learning.get_plan', 'ui.search', 'ui.describe', 'program.apply'],
        extended,
      ]),
    ).toEqual(['learning.get_plan', 'ui.search', 'ui.describe']);
    expect(
      narrowTutorToolNames([true, extended, ['learning.present', 'ui.search', 'program.apply']]),
    ).toEqual(['learning.present']);
    expect(narrowTutorToolNames([true, extended], ['ui.search'])).toEqual(legacy);
    expect(narrowTutorToolNames([true, extended], ['core_ui_describe'])).toEqual(legacy);
    expect(narrowTutorToolNames([true, extended], ['core_ui_search', 'ui.describe'])).toEqual(
      legacy,
    );
    expect(narrowTutorToolNames([true, extended, false])).toEqual([]);
  });

  test('per-model discovery choice is tri-state and never bypasses filters', () => {
    const legacy = [...TUTOR_TOOL_NAMES];
    const extended = [...TUTOR_TOOL_NAMES, ...TUTOR_DISCOVERY_TOOL_NAMES];
    expect(narrowTutorToolNames([true, true], [], true)).toEqual(extended);
    expect(narrowTutorToolNames([true, true], [], false)).toEqual(legacy);
    expect(narrowTutorToolNames([true, true], [], undefined)).toEqual(legacy);
    expect(narrowTutorToolNames([true, true], ['ui.search'], true)).toEqual(legacy);
    expect(narrowTutorToolNames([['learning.present', 'ui.search'], true], [], true)).toEqual([
      'learning.present',
    ]);
    expect(narrowTutorToolNames([true, legacy], [], true)).toEqual(legacy);
    expect(narrowTutorToolNames([true, extended], [], undefined)).toEqual(extended);
    expect(narrowTutorToolNames([true, extended], [], true)).toEqual(extended);
    expect(narrowTutorToolNames([true, extended], [], false)).toEqual(legacy);
  });

  test('explicit empty and disabled core grants keep tutoring off after a restart', async () => {
    const dataDir = await makeTempDir();
    const store = new GrantStore({ dataDir });
    store.setRouteGrants('default', { coreTools: [] });
    store.setTaskGrants('task-1', { coreTools: false });
    await store.flush();
    const restored = new GrantStore({ dataDir });
    await restored.load();
    expect(narrowTutorToolNames([restored.getRouteGrants('default').coreTools])).toEqual([]);
    expect(narrowTutorToolNames([restored.getTaskGrants('task-1').coreTools])).toEqual([]);
  });

  test('defaults deny everything: tools disabled, no groups, no consents, no grants', () => {
    const groups = createDefaultToolGroups();
    const defaultConsents = createDefaultConsents();
    expect(groups.enabled).toBe(false);
    expect(groups.groups).toEqual({ web: false, core: false, plugin: false, mcp: false });
    expect(defaultConsents).toEqual({
      web: false,
      network: false,
      host: false,
      privateNetwork: false,
    });

    const result = resolveTaskGrants({
      routeGrants: routeGrants({ web: true, coreTools: true }),
      requested: { web: true },
      groups,
      consents: defaultConsents,
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('unauthorized');
      expect(result.reason).toBe('tools_disabled');
      expect(result.message.trim().length).toBeGreaterThan(0);
    }
  });

  test('caller grants: default denied, llm.generate required, llm.tools required only for tool tasks', () => {
    const groups = allGroupsEnabled();
    const allowed = consents({ web: true });
    expect(resolveTaskGrants({ groups, consents: allowed, callerGrants: [] }).ok).toBe(false);
    const noGenerate = resolveTaskGrants({
      groups,
      consents: allowed,
      callerGrants: ['llm.tools'],
    });
    expect(noGenerate.ok).toBe(false);
    if (!noGenerate.ok) expect(noGenerate.reason).toBe('caller_generate_denied');

    const noTools = resolveTaskGrants({
      groups,
      consents: allowed,
      callerGrants: ['llm.generate'],
    });
    expect(noTools.ok).toBe(true);

    const toolsDenied = resolveTaskGrants({
      groups,
      consents: allowed,
      routeGrants: { web: true },
      requested: { web: true },
      callerGrants: ['llm.generate'],
    });
    expect(toolsDenied.ok).toBe(false);
    if (!toolsDenied.ok) expect(toolsDenied.reason).toBe('caller_tools_denied');

    const toolsAllowed = resolveTaskGrants({
      groups,
      consents: allowed,
      routeGrants: { web: true },
      requested: { web: true },
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(toolsAllowed).toEqual({ ok: true, effective: { web: true } });
  });

  test('web and network grants require daemon enabled, group, grant and explicit consent', () => {
    const baseInput = {
      requested: { web: true },
      callerGrants: ['llm.generate', 'llm.tools'] as const,
    };
    expect(
      resolveTaskGrants({
        ...baseInput,
        routeGrants: { web: true },
        groups: enabledGroups({ web: false }),
        consents: consents({ web: true }),
      }).ok,
    ).toBe(false);
    expect(
      resolveTaskGrants({
        ...baseInput,
        routeGrants: { web: true },
        groups: enabledGroups({ web: true }),
        consents: consents({ web: false }),
      }),
    ).toMatchObject({ ok: false, reason: 'web_consent' });
    expect(
      resolveTaskGrants({
        ...baseInput,
        routeGrants: {},
        groups: enabledGroups({ web: true }),
        consents: consents({ web: true }),
      }),
    ).toMatchObject({ ok: false, reason: 'web_not_granted' });

    const networkMissingConsent = resolveTaskGrants({
      requested: { network: true },
      routeGrants: { network: true },
      groups: enabledGroups(),
      consents: consents({ network: false }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(networkMissingConsent).toMatchObject({ ok: false, reason: 'network_consent' });
    const networkOk = resolveTaskGrants({
      requested: { network: true },
      routeGrants: { network: true },
      groups: enabledGroups(),
      consents: consents({ network: true }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(networkOk).toEqual({ ok: true, effective: { network: true } });
  });

  test('MCP per-server and per-tool grants are explicit and honor allow/deny lists', () => {
    const groups = enabledGroups({ mcp: true });
    const grants: ToolGrants = {
      mcpServers: {
        alpha: { enabled: true, allowedTools: ['search'] },
        beta: { enabled: true, deniedTools: ['delete'] },
        off: { enabled: false },
      },
    };
    expect(isMcpToolAllowed(grants.mcpServers?.alpha, 'search')).toBe(true);
    expect(isMcpToolAllowed(grants.mcpServers?.alpha, 'write')).toBe(false);
    expect(isMcpToolAllowed(grants.mcpServers?.beta, 'read')).toBe(true);
    expect(isMcpToolAllowed(grants.mcpServers?.beta, 'delete')).toBe(false);
    expect(isMcpToolAllowed(grants.mcpServers?.off, 'read')).toBe(false);

    const full = resolveTaskGrants({
      routeGrants: grants,
      groups,
      consents: consents(),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(Object.keys(full.effective.mcpServers ?? {}).sort()).toEqual(['alpha', 'beta']);
    }

    const narrowed = resolveTaskGrants({
      routeGrants: grants,
      requested: { mcpServers: ['alpha'] },
      groups,
      consents: consents(),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) expect(Object.keys(narrowed.effective.mcpServers ?? {})).toEqual(['alpha']);

    expect(
      resolveTaskGrants({
        routeGrants: grants,
        requested: { mcpServers: ['gamma'] },
        groups,
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'mcp_not_granted' });
    expect(
      resolveTaskGrants({
        routeGrants: grants,
        requested: { mcpServers: ['off'] },
        groups,
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'mcp_not_granted' });
    expect(
      resolveTaskGrants({
        routeGrants: { mcpServers: { alpha: { enabled: true } } },
        requested: { mcpServers: ['alpha'] },
        groups: enabledGroups({ mcp: false }),
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'tool_group_disabled' });
  });

  test('core and plugin grants narrow, enforce group flags and allow/deny lists', () => {
    const groups = enabledGroups({ core: true, plugin: true });
    const route: ToolGrants = {
      coreTools: ['alpha', 'beta'],
      pluginTools: {
        p1: { enabled: true, allowedTools: ['read'] },
        p2: { enabled: true, deniedTools: ['drop'] },
      },
    };
    expect(isCoreToolAllowed(route, 'alpha')).toBe(true);
    expect(isCoreToolAllowed(route, 'gamma')).toBe(false);
    expect(isPluginToolAllowed(route, 'p1', 'read')).toBe(true);
    expect(isPluginToolAllowed(route, 'p1', 'write')).toBe(false);
    expect(isPluginToolAllowed(route, 'p2', 'list')).toBe(true);
    expect(isPluginToolAllowed(route, 'p2', 'drop')).toBe(false);

    const narrowed = resolveTaskGrants({
      routeGrants: route,
      requested: { coreTools: ['alpha'], pluginTools: ['p1', 'list'] },
      groups,
      consents: consents(),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(narrowed.ok).toBe(true);
    if (narrowed.ok) {
      expect(narrowed.effective.coreTools).toEqual(['alpha']);
      expect(narrowed.effective.pluginTools).toEqual({
        p1: { enabled: true, allowedTools: ['read'] },
        p2: { enabled: true, allowedTools: ['list'], deniedTools: ['drop'] },
      });
    }

    expect(
      resolveTaskGrants({
        routeGrants: route,
        requested: { coreTools: ['gamma'] },
        groups,
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'core_not_granted' });
    expect(
      resolveTaskGrants({
        routeGrants: route,
        requested: { pluginTools: ['drop'] },
        groups,
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'plugin_not_granted' });
    expect(
      resolveTaskGrants({
        routeGrants: { coreTools: true },
        requested: { coreTools: ['alpha', 'beta'] },
        groups,
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toEqual({ ok: true, effective: { coreTools: ['alpha', 'beta'] } });
    expect(
      resolveTaskGrants({
        routeGrants: { coreTools: true },
        requested: { coreTools: ['alpha'] },
        groups: enabledGroups({ core: false }),
        consents: consents(),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'tool_group_disabled' });
  });

  test('harness tiers enforce grant, consent and max-requested boundaries', () => {
    const groups = enabledGroups({ web: true });
    const routeHost: ToolGrants = { harnessTier: 'host', hostConsent: true };
    expect(
      resolveTaskGrants({
        routeGrants: routeHost,
        requested: { harnessTier: 'host' },
        groups,
        consents: consents({ host: false }),
        callerGrants: ['llm.generate', 'llm.tools'],
      }),
    ).toMatchObject({ ok: false, reason: 'host_consent' });

    const hostAllowed = resolveTaskGrants({
      routeGrants: routeHost,
      requested: { harnessTier: 'host' },
      groups,
      consents: consents({ host: true }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(hostAllowed).toEqual({
      ok: true,
      effective: { harnessTier: 'host', hostConsent: true },
    });

    const workspaceRequested = resolveTaskGrants({
      routeGrants: routeHost,
      requested: { harnessTier: 'workspace' },
      groups,
      consents: consents({ host: true }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(workspaceRequested).toEqual({ ok: true, effective: { harnessTier: 'workspace' } });

    const exceeding = resolveTaskGrants({
      routeGrants: { harnessTier: 'workspace' },
      requested: { harnessTier: 'host' },
      groups,
      consents: consents({ host: true }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(exceeding).toMatchObject({ ok: false, reason: 'harness_tier_not_granted' });

    const hostConsentFlag = resolveTaskGrants({
      routeGrants: { harnessTier: 'host', hostConsent: false },
      requested: { harnessTier: 'host' },
      groups,
      consents: consents({ host: true }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(hostConsentFlag).toMatchObject({ ok: false, reason: 'host_consent' });
  });

  test('effective grants intersection never widens and task grant caps narrow', () => {
    const intersected = intersectToolGrants(
      {
        web: true,
        network: true,
        mcpServers: { a: { enabled: true, allowedTools: ['x', 'y'] } },
        coreTools: ['one', 'two'],
        pluginTools: { p: { enabled: true, deniedTools: ['bad'] } },
        harnessTier: 'host',
        hostConsent: true,
      },
      {
        web: true,
        mcpServers: { a: { enabled: true, allowedTools: ['y', 'z'] }, b: { enabled: true } },
        coreTools: ['two'],
        pluginTools: { p: { enabled: true, allowedTools: ['ok', 'bad'] } },
        harnessTier: 'workspace',
      },
    );
    expect(intersected.web).toBe(true);
    expect(intersected.network).toBeUndefined();
    expect(intersected.mcpServers).toEqual({ a: { enabled: true, allowedTools: ['y'] } });
    expect(intersected.coreTools).toEqual(['two']);
    expect(intersected.pluginTools).toEqual({
      p: { enabled: true, allowedTools: ['bad', 'ok'], deniedTools: ['bad'] },
    });
    expect(intersected.harnessTier).toBe('workspace');
    expect(intersected.hostConsent).toBeUndefined();

    const gated = gateToolGrants(
      { web: true, network: true, coreTools: true },
      enabledGroups({ web: true }),
      consents({ web: true }),
    );
    expect(gated.grants).toEqual({ web: true });
    expect(gated.denials.map((entry) => entry.reason)).toEqual([
      'network_consent',
      'tool_group_disabled',
    ]);

    const store = new GrantStore();
    store.setToolsEnabled(true);
    store.setToolGroup('web', true);
    store.setConsent('web', true);
    store.grantCaller('caller-1', 'llm.generate');
    store.grantCaller('caller-1', 'llm.tools');
    store.setRouteGrants('default', { web: true, coreTools: ['a', 'b'] });
    store.setTaskGrants('task-1', { web: true });
    const capped = store.resolveForTask({
      callerId: 'caller-1',
      routeKey: 'default',
      taskId: 'task-1',
      usesTools: true,
    });
    expect(capped).toEqual({ ok: true, effective: { web: true } });
  });
});

describe('GrantStore revocation and persistence', () => {
  function setupStore(options: GrantStoreOptions = {}) {
    const events: GrantRevocation[] = [];
    const errors: unknown[] = [];
    const store = new GrantStore({
      clock: () => 1_700_000_000_000,
      onError: (error) => errors.push(error),
      ...options,
    });
    store.onRevocation((event) => events.push(event));
    return { store, events, errors };
  }

  function authorizeToolRoute(store: GrantStore, callerId = 'caller-1', routeKey = 'default') {
    store.setToolsEnabled(true);
    store.setToolGroup('web', true);
    store.setToolGroup('core', true);
    store.setConsent('web', true);
    store.grantCaller(callerId, 'llm.generate');
    store.grantCaller(callerId, 'llm.tools');
    store.setRouteGrants(routeKey, { web: true, coreTools: ['a'] });
  }

  test('revoking llm.tools cancels bound tool tasks; revoking llm.generate cancels all caller tasks', () => {
    const { store, events } = setupStore();
    authorizeToolRoute(store);
    store.grantCaller('caller-2', 'llm.generate');

    const toolBinding = store.bindTask({
      taskId: 'task-tools',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { web: true },
      usesTools: true,
    });
    expect(toolBinding.ok).toBe(true);
    const plainBinding = store.bindTask({
      taskId: 'task-plain',
      callerId: 'caller-2',
      usesTools: false,
    });
    expect(plainBinding.ok).toBe(true);

    store.revokeCallerGrant('caller-1', 'llm.tools');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      reason: 'caller_grant_revoked',
      callerId: 'caller-1',
      grant: 'llm.tools',
      taskIds: ['task-tools'],
    });
    expect(store.getActiveTaskIds()).toEqual(['task-plain']);

    store.revokeCallerGrant('caller-2', 'llm.generate');
    expect(events[1]).toMatchObject({
      reason: 'caller_grant_revoked',
      callerId: 'caller-2',
      grant: 'llm.generate',
      taskIds: ['task-plain'],
    });
    expect(store.getActiveTaskIds()).toEqual([]);
  });

  test('disabling tools, a tool group or a consent cancels only affected active tasks', () => {
    const { store, events } = setupStore();
    authorizeToolRoute(store);
    store.bindTask({
      taskId: 'task-web',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { web: true },
      usesTools: true,
    });
    store.setConsent('web', false);
    expect(events.at(-1)).toMatchObject({
      reason: 'consent_revoked',
      consent: 'web',
      taskIds: ['task-web'],
    });
    expect(store.getActiveTaskIds()).toEqual([]);

    store.setConsent('web', true);
    store.bindTask({
      taskId: 'task-core',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { coreTools: ['a'] },
      usesTools: true,
    });
    store.setToolGroup('core', false);
    expect(events.at(-1)).toMatchObject({
      reason: 'tool_group_disabled',
      group: 'core',
      taskIds: ['task-core'],
    });

    store.setToolGroup('core', true);
    store.bindTask({
      taskId: 'task-web-2',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { web: true },
      usesTools: true,
    });
    store.setToolsEnabled(false);
    expect(events.at(-1)).toMatchObject({ reason: 'tools_disabled', taskIds: ['task-web-2'] });
  });

  test('route and task grant changes cancel affected tasks; no-op mutations do not', () => {
    const { store, events } = setupStore();
    authorizeToolRoute(store);
    store.bindTask({
      taskId: 'task-1',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { web: true },
      usesTools: true,
    });
    store.setRouteGrants('default', { web: true, coreTools: ['a'] });
    expect(events).toHaveLength(0);

    store.setRouteGrants('default', { coreTools: ['a'] });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      reason: 'route_grant_changed',
      routeKey: 'default',
      taskIds: ['task-1'],
    });
    expect(store.getActiveTaskIds()).toEqual([]);

    store.setRouteGrants('default', { web: true, coreTools: ['a'] });
    store.bindTask({
      taskId: 'task-2',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { web: true },
      usesTools: true,
    });
    store.setTaskGrants('task-2', { web: true, coreTools: ['a'] });
    expect(events).toHaveLength(1);
    expect(store.getActiveTaskIds()).toEqual(['task-2']);

    store.setTaskGrants('task-2', { web: true });
    expect(events).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ reason: 'task_grant_changed', taskIds: ['task-2'] });
    expect(store.getActiveTaskIds()).toEqual([]);

    store.setRouteGrants('default', { coreTools: ['a'] });
    store.bindTask({
      taskId: 'task-3',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { coreTools: ['a'] },
      usesTools: true,
    });
    expect(events).toHaveLength(2);
    store.setRouteGrants('default', { web: true, coreTools: ['a'] });
    expect(events).toHaveLength(2);
    expect(store.getActiveTaskIds()).toEqual(['task-3']);
  });

  test('host consent revocation cancels an active host-tier task', () => {
    const { store, events } = setupStore();
    store.setToolsEnabled(true);
    store.setConsent('host', true);
    store.grantCaller('caller-1', 'llm.generate');
    store.grantCaller('caller-1', 'llm.tools');
    store.setRouteGrants('default', { harnessTier: 'host', hostConsent: true });
    const bound = store.bindTask({
      taskId: 'task-host',
      callerId: 'caller-1',
      routeKey: 'default',
      requested: { harnessTier: 'host' },
      usesTools: true,
    });
    expect(bound.ok).toBe(true);
    store.setConsent('host', false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      reason: 'consent_revoked',
      consent: 'host',
      taskIds: ['task-host'],
    });
  });

  test('listener failures are reported and other listeners are still called', () => {
    const errors: unknown[] = [];
    const store = new GrantStore({ onError: (error) => errors.push(error) });
    const received: GrantRevocation[] = [];
    store.onRevocation(() => {
      throw new Error('listener failed');
    });
    store.onRevocation((event) => received.push(event));
    store.setToolsEnabled(true);
    store.grantCaller('caller-1', 'llm.generate');
    store.bindTask({ taskId: 'task-1', callerId: 'caller-1', usesTools: false });
    store.revokeCallerGrant('caller-1', 'llm.generate');
    expect(errors).toHaveLength(1);
    expect(received).toHaveLength(1);
  });

  test('persists and reloads caller, group, consent, route and task grants atomically', async () => {
    const dataDir = await makeTempDir();
    const { store } = setupStore({ dataDir });
    store.setToolsEnabled(true);
    store.setToolGroup('web', true);
    store.setToolGroup('mcp', true);
    store.setConsent('web', true);
    store.setConsent('network', true);
    store.setCallerGrants('caller-1', ['llm.generate', 'llm.tools']);
    store.setRouteGrants('grading', {
      web: true,
      mcpServers: { alpha: { enabled: true, allowedTools: ['search'] } },
    });
    store.setTaskGrants('task-1', { web: true });
    expect(store.isDirty).toBe(true);
    await store.flush();
    expect(store.isDirty).toBe(false);

    const raw = await readFile(join(dataDir, 'llm', 'grants.json'), 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      version: 1,
      callers: { 'caller-1': ['llm.generate', 'llm.tools'] },
      routes: { grading: { web: true } },
      tasks: { 'task-1': { web: true } },
    });

    const restored = new GrantStore({ dataDir, clock: () => 1_700_000_100_000 });
    await restored.load();
    expect(restored.getCallerGrants('caller-1')).toEqual(['llm.generate', 'llm.tools']);
    expect(restored.getToolGroups()).toEqual({
      enabled: true,
      groups: { web: true, core: false, plugin: false, mcp: true },
    });
    expect(restored.getConsents()).toEqual({
      web: true,
      network: true,
      host: false,
      privateNetwork: false,
    });
    expect(restored.getRouteGrants('grading')).toEqual({
      web: true,
      mcpServers: { alpha: { enabled: true, allowedTools: ['search'] } },
    });
    expect(restored.getTaskGrants('task-1')).toEqual({ web: true });
  });

  test('reload discards unflushed mutations and missing state starts empty', async () => {
    const dataDir = await makeTempDir();
    const store = new GrantStore({ dataDir });
    await store.load();
    expect(store.getToolGroups().enabled).toBe(false);
    store.grantCaller('caller-1', 'llm.generate');
    await store.flush();
    store.grantCaller('caller-1', 'llm.tools');
    expect(store.getCallerGrants('caller-1')).toEqual(['llm.generate', 'llm.tools']);
    await store.reload();
    expect(store.getCallerGrants('caller-1')).toEqual(['llm.generate']);
  });

  test('corrupt persisted state fails loudly instead of silently resetting grants', async () => {
    const dataDir = await makeTempDir();
    const errors: unknown[] = [];
    await mkdir(join(dataDir, 'llm'), { recursive: true });
    await writeFile(join(dataDir, 'llm', 'grants.json'), '{not-json', 'utf8');
    const store = new GrantStore({ dataDir, onError: (error) => errors.push(error) });
    await expect(store.load()).rejects.toThrow();
    expect(errors).toHaveLength(0);
  });

  test('persistence write failures are reported and surfaced', async () => {
    const errors: unknown[] = [];
    const store = new GrantStore({
      store: {
        async load() {
          return undefined;
        },
        async save() {
          throw new Error('disk full');
        },
      },
      onError: (error) => errors.push(error),
    });
    await expect(store.flush()).rejects.toThrow('disk full');
    expect(errors).toHaveLength(1);
  });

  test('bounded tables reject overflow instead of growing without limit', () => {
    const store = new GrantStore({ maxCallers: 1, maxRoutes: 1, maxTasks: 1, maxBindings: 1 });
    store.setCallerGrants('caller-1', ['llm.generate']);
    expect(() => store.setCallerGrants('caller-2', ['llm.generate'])).toThrow(GrantStoreError);
    store.setRouteGrants('route-1', { web: true });
    expect(() => store.setRouteGrants('route-2', { web: true })).toThrow(GrantStoreError);
    store.setTaskGrants('task-1', { web: true });
    expect(() => store.setTaskGrants('task-2', { web: true })).toThrow(GrantStoreError);
    store.setToolsEnabled(true);
    store.setToolGroup('web', true);
    store.setConsent('web', true);
    store.bindTask({ taskId: 'task-1', callerId: 'caller-1', usesTools: false });
    store.grantCaller('caller-1', 'llm.tools');
    store.setRouteGrants('route-1', { web: true });
    expect(
      store.bindTask({ taskId: 'task-2', callerId: 'caller-1', usesTools: false }),
    ).toMatchObject({ ok: false, code: 'invalid_request' });
  });

  test('invalid ids and unknown grants are rejected', () => {
    const store = new GrantStore();
    expect(() => store.grantCaller('', 'llm.generate')).toThrow(GrantStoreError);
    expect(() => store.grantCaller('caller-1', 'not-a-grant' as unknown as 'llm.generate')).toThrow(
      GrantStoreError,
    );
    expect(() => store.setRouteGrants(' default', { web: true })).toThrow(GrantStoreError);
    expect(() => store.setConsent('unknown' as 'web', true)).toThrow(GrantStoreError);
    expect(() => store.setToolGroup('unknown' as 'web', true)).toThrow(GrantStoreError);
  });

  test('requested task tool requirements cannot exceed route grants', () => {
    const input: TaskToolRequirements = { web: true, mcpServers: ['alpha'] };
    const result = resolveTaskGrants({
      routeGrants: { web: true },
      requested: input,
      groups: allGroupsEnabled(),
      consents: consents({ web: true }),
      callerGrants: ['llm.generate', 'llm.tools'],
    });
    expect(result).toMatchObject({ ok: false, reason: 'mcp_not_granted' });
  });

  test('exercise generation uses an isolated internal caller and stays tool-free', () => {
    expect(EXERCISE_GENERATION_CALLER_ID).toBe('ophinion.exercise-generation');
    expect(EXERCISE_GENERATION_PURPOSE).toBe('exercise-generation');
    expect(isToolFreeRequest({ purpose: EXERCISE_GENERATION_PURPOSE })).toBe(true);
    expect(isToolFreeRequest({ purpose: 'other' })).toBe(false);
    expect(isToolFreeRequest({ chat: { modelId: 'cfg/model' } as never })).toBe(true);
  });
});
