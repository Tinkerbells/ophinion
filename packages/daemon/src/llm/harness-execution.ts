// Harness attempt execution: process supervision and cancellation escalation, MCP endpoint
// lifetime, permission handling, workspace quota and teardown. Reports attempt state through
// TaskExecution; routing, retry and shutdown stay on the gateway facade.

import type {
  CatalogModel,
  JsonValue,
  ProviderCapabilities,
  ProviderConfig,
  TaskRecord,
  TaskResult,
  ToolGroupsSettings,
  ToolPolicy,
  ToolRef,
  ToolSourceRef,
} from '@ophinion/protocol/llm';
import { GatewayError, type SafeLogger } from './errors.js';
import type { TaskMcpEndpoint } from './mcp-server.js';
import { hasProgramAuthoringGrant } from './program-tools.js';
import { provisionProgramAuthoringWorkspace } from './program-workspace.js';
import type { TaskQueueScheduler } from './task-queue.js';
import { matchesToolRef, type TaskToolkit } from './tools.js';
import type { TaskMcpTokenRegistry } from './token-registry.js';
import type { WorkspaceManager } from './workspace.js';
import {
  createNodeProcessPort,
  DEFAULT_FORCE_EXIT_WAIT_MS,
  type HarnessAdapter,
  type HarnessAdapterRunResult,
  type HarnessCanonicalEvent,
  type HarnessChild,
  type HarnessPermissionDecision,
  type HarnessPermissionHandlerRequest,
  type HarnessRunDeps,
  type HarnessRunTask,
  type ProcessPort,
} from './providers/harness-process.js';
import {
  finalResultText,
  gatewayErrorFromEnvelope,
  permissionErrorMessage,
  permissionTimeoutErrorCode,
  raceWithAbort,
  type AttemptPermissionAuthorizer,
  type TaskExecution,
} from './task-execution.js';
import { validateStructuredOutput } from './model-tool-loop.js';

function nativePreapprovals(toolkit: TaskToolkit | null, policy: ToolPolicy): ToolRef[] {
  if (!toolkit) return policy.preapproved;
  const entries = toolkit.entries();
  return policy.preapproved.map((ref) => {
    const entry = entries.find((candidate) =>
      matchesToolRef(ref, candidate.tool, candidate.wireName),
    );
    return entry ? { kind: 'tool' as const, name: entry.wireName } : ref;
  });
}

type TutorTaskRequest = {
  readonly tutor?: unknown;
};

/** True only when the gateway explicitly authorized tutoring on this chat turn. */
export function isTutorTask(record: Pick<TaskRecord, 'request'>): boolean {
  const chat = record.request.chat as (TutorTaskRequest & object) | undefined;
  return chat !== undefined && chat.tutor !== undefined;
}

/**
 * Capability gate for tutor tool use. Only adapters that expose a verified isolated
 * task-MCP contract may run tutor tools; ordinary MCP capability is not enough.
 * OMP advertises isolatedMcpTools only after its exact version/help contract probe
 * succeeds; older persisted snapshots without the marker fail closed.
 */
export function supportsIsolatedTutorMcp(
  providerType: string,
  capabilities: ProviderCapabilities,
): boolean {
  return (
    providerType === 'omp' &&
    capabilities.harnessTools === true &&
    capabilities.coreMcpTools === true &&
    capabilities.isolatedMcpTools === true &&
    capabilities.permissionTiers.includes('no_tools') &&
    capabilities.toolCategories.includes('mcp')
  );
}

interface TrackedHarnessChild {
  pid: number | undefined;
  child: HarnessChild;
  exited: boolean;
  sent: Set<NodeJS.Signals>;
  graceTimer: unknown | null;
  watchdogTimer: unknown | null;
  detachExit: (() => void) | null;
  exit: Promise<void>;
  resolveExit: () => void;
}

export interface CancelablePort {
  port: ProcessPort;
  /** Detaches the abort listener; live children continue their escalation until exit. */
  cleanup: () => void;
  /** Terminates live children and resolves after actual exit or the bounded watchdog. */
  close: () => Promise<void>;
}

/**
 * Wraps a process port so every spawned child exit is tracked through cancellation and shutdown.
 * Signals are deduplicated per child; SIGTERM escalates to SIGKILL after the grace period and a
 * bounded watchdog releases awaiters if a killed process never reports exit.
 */
function createCancelablePort(
  base: ProcessPort,
  signal: AbortSignal,
  scheduler: TaskQueueScheduler,
  killGraceMs: number,
  onWatchdog: (error: unknown) => void,
): CancelablePort {
  const children = new Set<TrackedHarnessChild>();
  const graceMs =
    Number.isFinite(killGraceMs) && killGraceMs > 0 ? Math.max(1, Math.floor(killGraceMs)) : 1000;
  let cleaned = false;
  let closePromise: Promise<void> | null = null;

  const clearTimers = (tracked: TrackedHarnessChild): void => {
    if (tracked.graceTimer !== null) {
      scheduler.clearTimeout(tracked.graceTimer);
      tracked.graceTimer = null;
    }
    if (tracked.watchdogTimer !== null) {
      scheduler.clearTimeout(tracked.watchdogTimer);
      tracked.watchdogTimer = null;
    }
  };
  const finish = (tracked: TrackedHarnessChild): void => {
    if (tracked.exited) return;
    tracked.exited = true;
    clearTimers(tracked);
    const detach = tracked.detachExit;
    tracked.detachExit = null;
    detach?.();
    children.delete(tracked);
    tracked.resolveExit();
  };
  const send = (
    tracked: TrackedHarnessChild,
    childSignal: NodeJS.Signals,
    pidOverride?: number,
  ): void => {
    if (tracked.exited || tracked.sent.has(childSignal)) return;
    tracked.sent.add(childSignal);
    const pid = pidOverride ?? (tracked.pid !== undefined ? -tracked.pid : undefined);
    if (pid !== undefined) {
      try {
        base.kill(pid, childSignal);
        return;
      } catch {
        // Fall back to the child handle when process-group signalling is unavailable.
      }
    }
    try {
      tracked.child.kill(childSignal);
    } catch {
      // Process already exited.
    }
  };
  const scheduleWatchdog = (tracked: TrackedHarnessChild): void => {
    if (tracked.exited || tracked.watchdogTimer !== null) return;
    tracked.watchdogTimer = scheduler.setTimeout(() => {
      tracked.watchdogTimer = null;
      if (tracked.exited) return;
      onWatchdog(new Error('Harness child did not exit after forced kill'));
      finish(tracked);
    }, DEFAULT_FORCE_EXIT_WAIT_MS);
  };
  const scheduleEscalation = (tracked: TrackedHarnessChild): void => {
    if (tracked.exited || tracked.graceTimer !== null || tracked.watchdogTimer !== null) return;
    if (tracked.sent.has('SIGKILL')) {
      scheduleWatchdog(tracked);
      return;
    }
    tracked.graceTimer = scheduler.setTimeout(() => {
      tracked.graceTimer = null;
      if (tracked.exited) return;
      send(tracked, 'SIGKILL');
      if (tracked.exited) return;
      scheduleWatchdog(tracked);
    }, graceMs);
  };
  const terminate = (tracked: TrackedHarnessChild): void => {
    if (tracked.exited) return;
    send(tracked, 'SIGTERM');
    if (tracked.exited) return;
    scheduleEscalation(tracked);
  };
  const terminateAll = (): void => {
    for (const tracked of [...children]) terminate(tracked);
  };
  const findTracked = (pid: number): TrackedHarnessChild | undefined => {
    const target = Math.abs(pid);
    for (const tracked of children) {
      if (!tracked.exited && tracked.pid !== undefined && Math.abs(tracked.pid) === target) {
        return tracked;
      }
    }
    return undefined;
  };
  const port: ProcessPort = {
    platform: base.platform,
    spawn(command, args, options) {
      const child = base.spawn(command, args, options);
      let resolveExit!: () => void;
      const exit = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      const tracked: TrackedHarnessChild = {
        pid: child.pid,
        child,
        exited: false,
        sent: new Set(),
        graceTimer: null,
        watchdogTimer: null,
        detachExit: null,
        exit,
        resolveExit,
      };
      children.add(tracked);
      const detach = child.onExit(() => finish(tracked));
      if (tracked.exited) detach();
      else tracked.detachExit = detach;
      if (signal.aborted) terminate(tracked);
      return child;
    },
    kill(pid, childSignal) {
      if (childSignal === 0) return base.kill(pid, childSignal);
      const tracked = findTracked(pid);
      if (!tracked) return base.kill(pid, childSignal);
      if (tracked.exited) return false;
      if (tracked.sent.has(childSignal)) return true;
      tracked.sent.add(childSignal);
      try {
        return base.kill(pid, childSignal);
      } catch (error) {
        try {
          tracked.child.kill(childSignal);
          return true;
        } catch {
          throw error;
        }
      }
    },
  };
  const onAbort = (): void => terminateAll();
  if (signal.aborted) terminateAll();
  else signal.addEventListener('abort', onAbort, { once: true });
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener('abort', onAbort);
  };
  const close = (): Promise<void> => {
    cleanup();
    terminateAll();
    if (closePromise === null) {
      const waits = [...children].map((tracked) => tracked.exit);
      closePromise = Promise.all(waits).then(() => undefined);
    }
    return closePromise;
  };
  return { port, cleanup, close };
}

export interface HarnessExecutionOptions {
  record: TaskRecord;
  execution: TaskExecution;
  scheduler: TaskQueueScheduler;
  clock: () => number;
  logger: SafeLogger;
  maxToolCalls: number;
  report: (operation: string, error: unknown, taskId?: string) => void;
  redact: (text: string) => string;
  authorizePermission: AttemptPermissionAuthorizer;
  workspace: WorkspaceManager | undefined;
  mcpEndpoint: TaskMcpEndpoint | undefined;
  mcpEndpointUrl: string | undefined;
  getMcpEndpointUrl?: (() => string | undefined) | undefined;
  tokenRegistry: TaskMcpTokenRegistry | undefined;
  toolGroups?: ToolGroupsSettings | undefined;
  cliEntry?: string | undefined;
  harnessRunDeps: Partial<HarnessRunDeps> | undefined;
  toGatewayError: (error: unknown) => GatewayError;
}

export class HarnessExecution {
  private readonly options: HarnessExecutionOptions;
  private endpointRegistered = false;
  private cleaned = false;
  private readonly activePorts = new Set<CancelablePort>();

  private async closePort(port: CancelablePort): Promise<void> {
    try {
      await port.close();
    } finally {
      this.activePorts.delete(port);
    }
  }

  /**
   * Waits briefly for an aborted adapter invocation to finish spawning or reaping children so a
   * late child is still tracked before the port closes; a bounded watchdog prevents a stuck
   * adapter from holding shutdown forever.
   */
  private async awaitAdapterSettlement(
    run: Promise<HarnessAdapterRunResult> | null,
    operation: string,
    taskId: string,
  ): Promise<void> {
    if (run === null) return;
    const completion = run.then(
      () => undefined,
      () => undefined,
    );
    let timer: unknown = null;
    const watchdog = new Promise<void>((resolve) => {
      timer = this.options.scheduler.setTimeout(() => {
        timer = null;
        this.options.report(
          operation,
          new Error('Harness adapter did not settle after abort'),
          taskId,
        );
        resolve();
      }, DEFAULT_FORCE_EXIT_WAIT_MS);
    });
    try {
      await Promise.race([completion, watchdog]);
    } finally {
      if (timer !== null) this.options.scheduler.clearTimeout(timer);
    }
  }

  constructor(options: HarnessExecutionOptions) {
    this.options = options;
  }

  async ensureWorkspaceQuota(): Promise<void> {
    const { execution, workspace } = this.options;
    if (!execution.workspace || !workspace) return;
    const quota = await workspace.checkQuota(execution.taskId);
    if (!quota.ok) {
      throw new GatewayError({ code: quota.code, message: quota.message });
    }
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  async run(
    adapter: HarnessAdapter,
    config: ProviderConfig,
    model: CatalogModel,
    capabilities: ProviderCapabilities,
    policy: ToolPolicy,
    toolkit: TaskToolkit | null,
  ): Promise<{ result: TaskResult; usage: TaskRecord['usage'] }> {
    const { record, execution, scheduler, clock } = this.options;
    const tracker = execution.createBudgetTracker(model);
    const pricing = execution.pricingFor(model);
    if (this.endpointRegistered && this.options.mcpEndpoint) {
      this.options.mcpEndpoint.endTask(record.id);
      this.endpointRegistered = false;
    }
    const endpointUrl = this.options.getMcpEndpointUrl?.() ?? this.options.mcpEndpointUrl;
    const tutor = isTutorTask(record);
    const isolatedTutor = tutor && supportsIsolatedTutorMcp(config.type, capabilities);
    if (tutor && !isolatedTutor) {
      throw new GatewayError({
        code: 'unauthorized',
        message: 'Isolated tutor tools are unavailable for this provider',
      });
    }
    const programGrant =
      !tutor &&
      hasProgramAuthoringGrant(execution.effectiveGrants.coreTools, this.options.toolGroups);
    let endpoint: { url: string; token: string; serverName: string } | undefined;
    let envOverrides: Record<string, string> | undefined;
    let taskToken: string | undefined;
    const canAttachTaskMcp = tutor ? isolatedTutor : capabilities.coreMcpTools || programGrant;
    if (
      endpointUrl !== undefined &&
      toolkit &&
      this.options.tokenRegistry &&
      this.options.mcpEndpoint &&
      canAttachTaskMcp
    ) {
      const registered = this.options.mcpEndpoint.registerTask({
        taskId: record.id,
        toolkit,
        signal: execution.signal,
        deadlineAt: tracker.deadlineMs,
        requestPermission: async (request, context) => {
          const ref: ToolRef =
            request.source.kind === 'mcp' && request.source.serverId !== undefined
              ? {
                  kind: 'mcp',
                  server: request.source.serverId,
                  tool: request.tool.name,
                }
              : { kind: 'tool', name: request.tool.name };
          const decision = await this.options.authorizePermission({
            source: request.source,
            tool: ref,
            wireName: request.wireName,
            category: request.category,
            arguments: request.arguments,
            policy,
            tracker,
            signal: context.signal,
          });
          if (decision.decision === 'allow') return { allow: true };
          if (
            decision.reason === 'permission_timeout' ||
            decision.reason === 'deadline' ||
            decision.reason === 'cancelled'
          ) {
            execution.notePermissionInterrupted(permissionTimeoutErrorCode(decision.reason));
          }
          return {
            allow: false,
            message: this.options.redact(decision.message || 'Permission denied'),
            errorCode: 'permission_denied',
          };
        },
      });
      this.endpointRegistered = true;
      taskToken = registered.token;
      if ((tutor ? isolatedTutor : capabilities.coreMcpTools) && toolkit.size > 0) {
        endpoint = { url: endpointUrl, token: registered.token, serverName: 'ophinion' };
      }
      if (programGrant && execution.workspace?.path) {
        const provisioned = await provisionProgramAuthoringWorkspace({
          workspacePath: execution.workspace.path,
          mcpUrl: endpointUrl,
          token: registered.token,
          ...(this.options.cliEntry !== undefined ? { cliEntry: this.options.cliEntry } : {}),
          existingPath: this.options.harnessRunDeps?.env?.PATH ?? process.env.PATH ?? '',
        });
        envOverrides = provisioned.envOverrides;
      }
    }
    const harnessWorkspacePath = execution.workspace?.path;
    if (!harnessWorkspacePath) {
      throw new GatewayError({
        code: 'workspace_limit',
        message: 'Harness task has no provisioned workspace',
      });
    }
    const harnessController = new AbortController();
    let capExceeded = false;
    let workspaceLimitError: GatewayError | null = null;
    let harnessStarts = execution.toolCalls.total;
    const abortHarnessFromParent = (): void => {
      if (!harnessController.signal.aborted) {
        harnessController.abort(execution.signal.reason);
      }
    };
    if (execution.signal.aborted) abortHarnessFromParent();
    else execution.signal.addEventListener('abort', abortHarnessFromParent, { once: true });
    const onCanonicalEvent = (event: HarnessCanonicalEvent): void => {
      if (event.type === 'output') {
        if (capabilities.streaming === true) execution.emitContentDelta('text', event.delta);
        return;
      }
      if (event.type === 'reasoning') {
        if (capabilities.streaming === true && capabilities.reasoningStream === true) {
          execution.emitContentDelta('reasoning', event.delta);
        }
        return;
      }
      if (event.type === 'tool_call_finished' && execution.workspace && this.options.workspace) {
        const workspace = this.options.workspace;
        void workspace
          .checkQuota(record.id)
          .then((quota) => {
            if (quota.ok || harnessController.signal.aborted) return;
            workspaceLimitError = new GatewayError({ code: quota.code, message: quota.message });
            harnessController.abort(workspaceLimitError);
          })
          .catch((error) => this.options.report('harness-workspace-quota', error, record.id));
        return;
      }
      if (event.type !== 'tool_call_started') return;
      harnessStarts += 1;
      if (harnessStarts > this.options.maxToolCalls && !capExceeded) {
        capExceeded = true;
        harnessController.abort(
          new GatewayError({
            code: 'llm_tool_limit',
            message: `Tool call limit of ${this.options.maxToolCalls} reached`,
            details: { limit: this.options.maxToolCalls },
          }),
        );
      }
    };
    const basePort = this.options.harnessRunDeps?.port ?? createNodeProcessPort();
    const killGraceMs =
      this.options.harnessRunDeps?.killGraceMs ??
      (typeof config.settings.killGraceMs === 'number' ? config.settings.killGraceMs : 1000);
    const cancelPort = createCancelablePort(
      basePort,
      harnessController.signal,
      scheduler,
      killGraceMs,
      (error) => this.options.report('harness-exit-watchdog', error, record.id),
    );
    this.activePorts.add(cancelPort);
    execution.setAbortCleanup(cancelPort.cleanup);
    const requestedTier =
      record.routeSnapshot.toolPolicy.harnessTier ??
      record.request.tools?.harnessTier ??
      'no_tools';
    const tier = tutor ? 'no_tools' : requestedTier;
    const reasoningLevel = record.request.route?.reasoningLevel;
    const isolatedToolNames =
      isolatedTutor && toolkit ? toolkit.entries().map((entry) => entry.wireName) : undefined;
    const harnessTask: HarnessRunTask = {
      prompt: record.request.messages
        .map((message) => `${message.role}: ${message.content}`)
        .join('\n\n'),
      cwd: harnessWorkspacePath,
      tier,
      network: tutor ? false : execution.effectiveGrants.network === true,
      preapproved: tutor ? [] : nativePreapprovals(toolkit, record.routeSnapshot.toolPolicy),
      ...(isolatedTutor ? { isolatedMcp: true } : {}),
      ...(isolatedToolNames !== undefined && isolatedToolNames.length > 0
        ? { mcpToolNames: isolatedToolNames }
        : {}),
      ...(endpoint !== undefined ? { mcpEndpoint: endpoint } : {}),
      ...(envOverrides !== undefined ? { envOverrides } : {}),
      ...(taskToken !== undefined ? { redactionSecrets: [taskToken] } : {}),
      model: record.routeSnapshot.model,
      ...(reasoningLevel !== undefined && model.thinkingOptions?.includes(reasoningLevel)
        ? { reasoningLevel }
        : {}),
      ...(record.request.responseSchema !== undefined
        ? { responseSchema: record.request.responseSchema }
        : {}),
      timeoutMs: Math.max(1, tracker.remainingWallMs()),
      signal: harnessController.signal,
    };
    const permissionHandler = async (
      request: HarnessPermissionHandlerRequest,
    ): Promise<HarnessPermissionDecision> => {
      let parsedArguments: unknown;
      if (request.argumentsPreview !== undefined) {
        try {
          parsedArguments = JSON.parse(request.argumentsPreview) as unknown;
        } catch {
          parsedArguments = undefined;
        }
      }
      const started = clock();
      const decision = await this.options.authorizePermission({
        source: { kind: request.source } as ToolSourceRef,
        tool: request.tool,
        wireName: request.wireName,
        category: request.category,
        arguments: parsedArguments,
        policy,
        tracker,
        signal: harnessController.signal,
      });
      if (execution.permissionRequested) {
        tracker.recordPermissionWait(Math.max(0, clock() - started));
      }
      if (decision.decision === 'allow') return { decision: 'allow' };
      if (
        decision.reason === 'permission_timeout' ||
        decision.reason === 'deadline' ||
        decision.reason === 'cancelled'
      ) {
        execution.notePermissionInterrupted(permissionTimeoutErrorCode(decision.reason));
      }
      return {
        decision: 'deny',
        message: this.options.redact(decision.message || 'Permission denied'),
      };
    };
    const runDeps: HarnessRunDeps = {
      ...this.options.harnessRunDeps,
      port: cancelPort.port,
      permissionHandler,
      onCanonicalEvent,
      ...(this.options.harnessRunDeps?.reporter !== undefined
        ? { reporter: this.options.harnessRunDeps.reporter }
        : {}),
    };
    let outcome!: HarnessAdapterRunResult;
    let adapterRun: Promise<HarnessAdapterRunResult> | null = null;
    let adapterSettled = false;
    let callId: string;
    try {
      callId = await execution.beginDispatch(tracker, record.request.messages, 'harness');
      harnessTask.timeoutMs = Math.max(1, tracker.remainingWallMs());
      adapterRun = adapter.run(harnessTask, runDeps);
      outcome = await raceWithAbort(
        adapterRun,
        harnessController.signal,
        () =>
          capExceeded
            ? new GatewayError({
                code: 'llm_tool_limit',
                message: `Tool call limit of ${this.options.maxToolCalls} reached`,
                details: { limit: this.options.maxToolCalls },
              })
            : (workspaceLimitError ?? execution.abortError()),
        (error) => this.options.report('harness-late-error', error, record.id),
      );
      adapterSettled = true;
      if (outcome.final !== null && outcome.final.text.length > 0) execution.markOutputEmitted();
      if (
        outcome.toolCallCount > 0 ||
        outcome.events.some((event) => event.type === 'tool_call_started')
      ) {
        execution.markToolCalled();
      }
    } finally {
      execution.signal.removeEventListener('abort', abortHarnessFromParent);
      execution.setAbortCleanup(null);
      if (!adapterSettled) {
        await this.awaitAdapterSettlement(adapterRun, 'harness-adapter-exit-watchdog', record.id);
      }
      await this.closePort(cancelPort);
    }
    let eventToolCalls = 0;
    for (const event of outcome.events) {
      if (event.type === 'tool_call_started') {
        eventToolCalls += 1;
      } else if (event.type === 'tool_call_finished') {
        execution.auditToolCall({
          callId: event.callId,
          name: event.name,
          source: event.source,
          category: event.category,
          durationMs: event.durationMs,
          status: event.status,
        });
      }
    }
    const totalToolCalls = Math.max(outcome.toolCallCount, eventToolCalls);
    if (totalToolCalls > execution.toolCalls.total) {
      execution.toolCalls.total = totalToolCalls;
      this.options.logger.info('llm.harness.tool_summary', {
        taskId: record.id,
        total: totalToolCalls,
      });
    }
    await execution.recordProviderUsage(tracker, outcome.usage, pricing, callId);
    if (totalToolCalls > this.options.maxToolCalls) {
      throw new GatewayError({
        code: 'llm_tool_limit',
        message: `Tool call limit of ${this.options.maxToolCalls} reached`,
        details: { limit: this.options.maxToolCalls },
      });
    }
    if (execution.permissionErrorCode !== null) {
      throw new GatewayError({
        code: execution.permissionErrorCode,
        message: permissionErrorMessage(execution.permissionErrorCode),
      });
    }
    if (outcome.cancelled || execution.signal.aborted) throw execution.abortError();
    if (outcome.timedOut) {
      throw new GatewayError({ code: 'llm_timeout', message: 'Harness timed out' });
    }
    if (!outcome.ok || outcome.final === null) {
      const error = outcome.error
        ? gatewayErrorFromEnvelope(outcome.error)
        : new GatewayError({ code: 'internal', message: 'Harness produced no result' });
      throw error;
    }
    if (outcome.final.text.length > 0) execution.markOutputEmitted();
    if (execution.toolCalls.total > 0) execution.markToolCalled();
    await this.ensureWorkspaceQuota();
    let structured: JsonValue | undefined;
    let repairedOutputText: string | undefined;
    if (record.request.responseSchema) {
      const initial = outcome.final.structured ?? outcome.final.text;
      structured = await validateStructuredOutput({
        schema: record.request.responseSchema,
        tracker,
        initial,
        clock,
        toGatewayError: this.options.toGatewayError,
        repairBudgetError: () => tracker.checkRemainingOutput() ?? tracker.checkRemainingCost(),
        generateRepair: async (prompt) => {
          const callId = await execution.beginDispatch(
            tracker,
            [{ role: 'user', content: prompt }],
            'repair',
          );
          const repairTask: HarnessRunTask = {
            ...harnessTask,
            prompt,
            tier: 'no_tools',
            network: false,
            preapproved: [],
            mcpEndpoint: undefined,
            envOverrides: undefined,
            redactionSecrets: undefined,
            timeoutMs: Math.max(1, tracker.remainingWallMs()),
          };
          const repairPort = createCancelablePort(
            basePort,
            execution.signal,
            scheduler,
            killGraceMs,
            (error) => this.options.report('harness-repair-exit-watchdog', error, record.id),
          );
          this.activePorts.add(repairPort);
          let repairRun: Promise<HarnessAdapterRunResult> | null = null;
          let repairSettled = false;
          try {
            repairRun = adapter.run(repairTask, { ...runDeps, port: repairPort.port });
            const repaired = await raceWithAbort(
              repairRun,
              execution.signal,
              () => execution.abortError(),
              (error) => this.options.report('harness-repair-late-error', error, record.id),
            );
            repairSettled = true;
            await execution.recordProviderUsage(tracker, repaired.usage, pricing, callId);
            let repairedText = repaired.final?.text ?? '';
            if (repairedText.length === 0 && repaired.final?.structured !== undefined) {
              repairedText = JSON.stringify(repaired.final.structured);
            }
            if (repairedText.length > 0) repairedOutputText = repairedText;
            return repaired.final?.structured !== undefined
              ? repaired.final.structured
              : (repaired.final?.text ?? '');
          } finally {
            if (!repairSettled) {
              await this.awaitAdapterSettlement(
                repairRun,
                'harness-repair-adapter-exit-watchdog',
                record.id,
              );
            }
            await this.closePort(repairPort);
          }
        },
      });
    }
    const text = finalResultText(repairedOutputText ?? outcome.final.text, structured);
    const result: TaskResult = {
      text,
      ...(structured !== undefined ? { structured } : {}),
      usage: tracker.totals(),
    };
    return { result, usage: result.usage };
  }

  async cleanup(): Promise<void> {
    if (this.cleaned) return;
    this.cleaned = true;
    const { execution, record, workspace } = this.options;
    for (const port of [...this.activePorts]) {
      await this.closePort(port);
    }
    if (this.endpointRegistered && this.options.mcpEndpoint) {
      this.options.mcpEndpoint.endTask(record.id);
    }
    this.endpointRegistered = false;
    execution.toolkit?.clear();
    if (execution.workspace && workspace) {
      try {
        await workspace.release(record.id);
      } catch (error) {
        this.options.report('workspace-release', error, record.id);
      }
      execution.workspace = null;
    }
  }
}
