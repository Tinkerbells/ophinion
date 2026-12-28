import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { PluginCapability } from '@ophinion/protocol/plugin';
import {
  CHAT_PAGE_MAX_BYTES,
  CHAT_SESSIONS_PAGE_LIMIT_MAX,
  CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
  ChatSessionsSyncArgsSchema,
  ChatTranscriptSyncArgsSchema,
  llmSyncResources,
  type RoutingConfig,
} from '@ophinion/protocol/llm';
import { openDaemonDatabase, type DaemonDatabase } from '../database/index.js';
import { ChatSessionCoordinator } from '../llm/chat-coordinator.js';
import { ExerciseBank, exerciseBankModule } from '../llm/exercise-bank.js';
import { ExerciseGenerationService, exerciseGenerationModule } from '../llm/exercise-generation.js';
import { ExerciseService } from '../llm/exercise-service.js';
import { chatSessionsModule, ChatSessionStore } from '../llm/chat-store.js';
import { createChatSync } from '../llm/chat-sync.js';
import { ProgramGenerationService } from '../llm/program-generation.js';
import { StudyService } from '../llm/study-service.js';
import { TutorAccessController, tutorAccessModule } from '../llm/tutor-access.js';
import { TutorProgramService } from '../llm/tutor-program.js';
import { TutorService } from '../llm/tutor-service.js';
import { programGenerationsModule } from '../llm/program-generation-schema.js';
import { redactSecrets } from '../llm/errors.js';
import type { SyncPageRequest } from '@ophinion/protocol/sync/descriptor';
import {
  exerciseModes,
  learningWidgets,
  PluginHost,
  registerFirstPartyExerciseModes,
} from '@ophinion/plugin-host';
import {
  BuiltinWebTools,
  ConfigStore,
  createBuiltinProviderRegistry,
  createLlmSettingsRouter,
  createLlmSyncProjections,
  createSafeLogger,
  GrantStore,
  LlmGateway,
  LOCAL_RUNTIME_CALLER_ID,
  McpManager,
  PermissionEngine,
  ProviderSnapshotCache,
  SecretStore,
  TaskContentService,
  TaskMcpEndpoint,
  TaskMcpTokenRegistry,
  TaskStore,
  ToolRegistry,
  PluginToolRegistrar,
  WorkspaceManager,
  registerProgramAuthoringTools,
  type McpHttpRequest,
  type McpHttpResponse,
  WEB_SEARCH_SECRET_KEY,
  mcpSecretKey,
  providerSecretKey,
  type LlmSyncProjections,
  type ProviderRegistry,
  type TaskQueue,
  type LlmSettingsRouter,
  type StorageRecoveryOptions,
  type StructuredLogSink,
} from '../llm/index.js';
import type { RuntimeConnectionIdentity, RuntimeConnectionPort } from './connection.js';
import { createBoundedFileLogSink, createRedactingLogSink } from './logging.js';
import {
  createInMemorySyncDelivery,
  SyncDomainError,
  SyncSequencer,
  type InMemorySyncDelivery,
  type SyncDeliveryMessage,
  type SyncTransactionCoordinatorOptions,
} from '../sync/index.js';
import { LearningCore } from '../learning/index.js';
import {
  createRuntimeDispatcher,
  type RegisterResourceOptions,
  type RegisterTransactionOptions,
  type RuntimeDispatcher,
} from './routes.js';
import {
  createInstanceIdentity,
  acquireInstanceLock,
  loadOrCreateDaemonIdentity,
  publishInstanceRecord,
  releaseInstanceLock,
  removeInstanceRecord,
  type RuntimeInstanceIdentity,
} from './instance.js';
import { resolveRuntimeEndpoint, type RuntimeEndpoint } from './endpoint.js';
import {
  createRuntimeServer,
  type RuntimeAddress,
  type RuntimeServer,
  type RuntimeServerOptions,
} from './server.js';
import {
  createRuntimeTokenAuthenticator,
  loadOrCreateRuntimeToken,
  type RuntimeTokenAuthenticator,
} from './token.js';

const DEFAULT_SERVER_VERSION = '0.0.0';
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface DaemonRuntimeOptions {
  dataDir: string;
  /** Injected token; when omitted the runtime loads or creates `<dataDir>/runtime/token`. */
  token?: string;
  /** Explicit local IPC endpoint path; defaults to `<dataDir>/runtime/daemon.sock`. */
  endpoint?: string;
  /** Enables the loopback TCP listener. Defaults to true; desktop launches set false. */
  tcp?: boolean;
  /** Marks the instance record as owned by the desktop host. */
  desktopManaged?: boolean;
  host?: string;
  port?: number;
  allowedOrigins?: readonly string[];
  serverVersion?: string;
  hostVersion?: string;
  pluginServices?: ReadonlyMap<PluginCapability, unknown>;
  handshakeTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxFrameBytes?: number;
  maxPayloadBytes?: number;
  maxConnections?: number;
  closeGraceMs?: number;
  maxResourceRoutes?: number;
  maxTransactionRoutes?: number;
  transactionLimits?: SyncTransactionCoordinatorOptions;
  learningPlanLimit?: number;
  learningSnapshotEvery?: number;
  shutdownTimeoutMs?: number;
  now?: () => number;
  onError?: (error: unknown, context: string) => void;
  storageRecovery?: StorageRecoveryOptions;
  /** Overrides the bounded local log sink; defaults to `<dataDir>/runtime/daemon.log`. */
  logSink?: StructuredLogSink;
  /** Derives resource and command authorization from the authenticated connection. */
  connectionIdentity?: (connection: RuntimeConnectionPort) => RuntimeConnectionIdentity;
}

export interface DaemonLlmServices {
  readonly secrets: SecretStore;
  readonly configStore: ConfigStore;
  readonly grants: GrantStore;
  readonly permissions: PermissionEngine;
  readonly workspaces: WorkspaceManager;
  readonly taskStore: TaskStore;
  readonly taskQueue: TaskQueue;
  readonly providerRegistry: ProviderRegistry;
  readonly toolRegistry: ToolRegistry;
  readonly pluginTools: PluginToolRegistrar;
  readonly mcp: McpManager;
  readonly webTools: BuiltinWebTools;
  readonly gateway: LlmGateway;
  readonly taskContent: TaskContentService;
  readonly projections: LlmSyncProjections;
  readonly settingsRouter: LlmSettingsRouter;
  readonly programGeneration: ProgramGenerationService;
  readonly taskMcpEndpoint: TaskMcpEndpoint;
  readonly taskMcpTokens: TaskMcpTokenRegistry;
  getRoutingConfig(): RoutingConfig | undefined;
}

export type DaemonLearningService = Pick<
  LearningCore,
  | 'conceptViews'
  | 'conceptView'
  | 'plan'
  | 'journalSeq'
  | 'studyConceptVersion'
  | 'studyEligible'
  | 'studyPlan'
  | 'confirmStudyStep'
  | 'studyReceipt'
>;

export interface DaemonRuntime {
  readonly dataDir: string;
  readonly sequencer: SyncSequencer;
  readonly delivery: InMemorySyncDelivery;
  readonly pluginHost: PluginHost;
  readonly llm: DaemonLlmServices;
  readonly learning: DaemonLearningService;
  start(): Promise<RuntimeAddress>;
  stop(): Promise<void>;
  whenStopped(): Promise<void>;
  address(): RuntimeAddress | undefined;
  registerResource<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
    options: RegisterResourceOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
  ): void;
  registerTransaction<TArgs, TIntent>(options: RegisterTransactionOptions<TArgs, TIntent>): void;
  retireSession(clientId: string): Promise<void>;
}

function contextWithTask(base: string, taskId: string | undefined): string {
  return taskId === undefined ? base : `${base}:${taskId}`;
}

function mcpEndpointUrlFromAddress(address: RuntimeAddress | undefined): string | undefined {
  return address?.mcpUrl;
}

function isLocalAdmin(identity: RuntimeConnectionIdentity): boolean {
  return identity.admin && identity.callerId === LOCAL_RUNTIME_CALLER_ID;
}

function authorizeChat(identity: RuntimeConnectionIdentity, validArgs: boolean): void {
  if (!isLocalAdmin(identity)) {
    throw new SyncDomainError({ code: 'unauthorized', message: 'Local chat access required' });
  }
  if (!validArgs) {
    throw new SyncDomainError({ code: 'invalid_request', message: 'Invalid chat arguments' });
  }
}

function createReporter(
  onError: ((error: unknown, context: string) => void) | undefined,
  fallback: (error: unknown, context: string) => void,
): (error: unknown, context: string) => void {
  if (onError) {
    return (error, context) => {
      try {
        onError(error, context);
      } catch (reporterError) {
        fallback(reporterError, `${context}:reporter`);
      }
    };
  }
  return fallback;
}

async function boundedStep(
  label: string,
  work: () => Promise<void> | void,
  timeoutMs: number,
  report: (error: unknown, context: string) => void,
): Promise<void> {
  let resolveTimer!: () => void;
  const timer = new Promise<void>((resolve) => {
    resolveTimer = resolve;
  });
  const handle = setTimeout(resolveTimer, timeoutMs);
  handle.unref?.();
  const workPromise = Promise.resolve().then(work);
  try {
    await Promise.race([workPromise, timer]);
  } catch (error) {
    report(error, `shutdown:${label}`);
  } finally {
    clearTimeout(handle);
  }
}

async function preloadPersistedConfig(
  configStore: ConfigStore,
  secrets: SecretStore,
  providerRegistry: ProviderRegistry,
  mcp: McpManager,
  report: (error: unknown, context: string) => void,
): Promise<void> {
  for (const config of await configStore.listProviders()) {
    try {
      if (providerRegistry.validateConfig(config).valid) providerRegistry.upsertConfig(config);
    } catch (error) {
      report(error, `provider:load:${config.id}`);
    }
  }
  for (const config of await configStore.listMcpServers()) {
    try {
      const keys = config.transport === 'stdio' ? config.envKeys : config.headerNames;
      const secretValues: Record<string, string> = {};
      const secretPresence: Record<string, boolean> = {};
      for (const key of keys) {
        const value = await secrets.get(mcpSecretKey(config.id, key));
        secretPresence[key] = value !== null;
        if (value !== null) secretValues[key] = value;
      }
      await mcp.upsertServer({ config, secrets: secretValues, secretPresence });
    } catch (error) {
      report(error, `mcp:load:${config.id}`);
    }
  }
}

function buildServerOptions(
  options: DaemonRuntimeOptions,
  base: {
    authenticator: RuntimeTokenAuthenticator;
    dispatcher: RuntimeDispatcher;
    serverVersion: string;
    daemonId: string;
    endpoint: RuntimeEndpoint;
    tcp: boolean;
    shutdownTimeoutMs: number;
    report: (error: unknown, context: string) => void;
    delivery: InMemorySyncDelivery;
    mcpHandler?: (
      request: McpHttpRequest,
      options?: { expectedTaskId?: string },
    ) => Promise<McpHttpResponse>;
  },
): RuntimeServerOptions {
  return {
    authenticator: base.authenticator,
    dispatcher: base.dispatcher,
    serverVersion: base.serverVersion,
    daemonId: base.daemonId,
    endpoint: base.endpoint,
    tcp: base.tcp,
    shutdownTimeoutMs: base.shutdownTimeoutMs,
    onError: base.report,
    onConnectionClosed: (connection) => base.delivery.detachSource(connection),
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
    ...(options.handshakeTimeoutMs !== undefined
      ? { handshakeTimeoutMs: options.handshakeTimeoutMs }
      : {}),
    ...(options.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: options.heartbeatIntervalMs }
      : {}),
    ...(options.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
    ...(options.maxPayloadBytes !== undefined ? { maxPayloadBytes: options.maxPayloadBytes } : {}),
    ...(options.maxConnections !== undefined ? { maxConnections: options.maxConnections } : {}),
    ...(options.closeGraceMs !== undefined ? { closeGraceMs: options.closeGraceMs } : {}),
    ...(base.mcpHandler !== undefined ? { mcpHandler: base.mcpHandler } : {}),
  };
}

function createStopController(deps: {
  server: RuntimeServer;
  dispatcher: RuntimeDispatcher;
  settingsRouter: LlmSettingsRouter;
  learning: LearningCore;
  gateway: LlmGateway;
  projections: LlmSyncProjections;
  taskMcpEndpoint: TaskMcpEndpoint;
  taskMcpTokens: TaskMcpTokenRegistry;
  database: DaemonDatabase;
  detachChat: () => void;
  providerRegistry: ProviderRegistry;
  pluginHost: PluginHost;
  delivery: InMemorySyncDelivery;
  shutdownTimeoutMs: number;
  report: (error: unknown, context: string) => void;
}): () => Promise<void> {
  let stopPromise: Promise<void> | undefined;
  return () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      await boundedStep('server', () => deps.server.stop(), deps.shutdownTimeoutMs, deps.report);
      await boundedStep(
        'dispatcher',
        () => deps.dispatcher.close(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'settings',
        async () => {
          try {
            await deps.settingsRouter.flush();
          } finally {
            deps.settingsRouter.dispose();
          }
        },
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'providerCache',
        () => deps.providerRegistry.flushCache(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'learning',
        () => deps.learning.close(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'pluginHost',
        () => deps.pluginHost.close(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'gateway',
        () => deps.gateway.shutdown(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'taskMcp',
        () => {
          deps.taskMcpEndpoint.endAll();
          deps.taskMcpTokens.revokeAll();
        },
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep('chat', deps.detachChat, deps.shutdownTimeoutMs, deps.report);
      await boundedStep(
        'projections',
        () => deps.projections.closeAndDrain(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'delivery',
        () => deps.delivery.close(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
      await boundedStep(
        'database',
        () => deps.database.close(),
        deps.shutdownTimeoutMs,
        deps.report,
      );
    })();
    return stopPromise;
  };
}

interface ResolvedRuntimeInstance {
  dataDir: string;
  database: DaemonDatabase;
  endpoint: RuntimeEndpoint;
  identity: RuntimeInstanceIdentity;
}

/**
 * Acquires the per-data-directory instance lock before any store opens, resolves the local IPC
 * endpoint, and releases the lock if runtime construction fails.
 */
export async function createDaemonRuntime(options: DaemonRuntimeOptions): Promise<DaemonRuntime> {
  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new RangeError('DaemonRuntime requires a dataDir');
  }
  const dataDir = resolve(options.dataDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const now = options.now ?? Date.now;
  const identity = createInstanceIdentity(now);
  await acquireInstanceLock(dataDir, identity);
  let database: DaemonDatabase | undefined;
  const report = createReporter(options.onError, (_error, context) => {
    console.error(`[ophinion/daemon] ${context}`);
  });
  try {
    const endpoint = await resolveRuntimeEndpoint(dataDir, options.endpoint);
    database = await openDaemonDatabase({
      path: join(dataDir, 'daemon.db'),
      modules: [
        chatSessionsModule,
        programGenerationsModule,
        tutorAccessModule,
        exerciseBankModule,
        exerciseGenerationModule,
      ],
      now: () => new Date(now()),
      onCheckpointError: (error) => report(error, 'database:checkpoint'),
      onWarning: (message, error) => report(error, `database:${message}`),
    });
    return await createDaemonRuntimeInstance(options, { dataDir, endpoint, identity, database });
  } catch (error) {
    try {
      database?.close();
    } catch (closeError) {
      report(closeError, 'startup:database-close');
    }
    await releaseInstanceLock(dataDir, identity).catch(() => undefined);
    throw error;
  }
}

/**
 * Creates the single daemon runtime instance: shared sequencer and delivery, LLM services,
 * plugin host, route registries, WebSocket server and idempotent bounded shutdown.
 */
async function createDaemonRuntimeInstance(
  options: DaemonRuntimeOptions,
  resolved: ResolvedRuntimeInstance,
): Promise<DaemonRuntime> {
  const { dataDir, endpoint, identity, database } = resolved;
  const now = options.now ?? Date.now;
  const baseLogSink =
    options.logSink ??
    createBoundedFileLogSink({ filePath: join(dataDir, 'runtime', 'daemon.log') });
  let redactLogText: (text: string) => string = (text) => text;
  const logSink = createRedactingLogSink(baseLogSink, (text) => redactLogText(text));
  const fallbackReport = (error: unknown, context: string): void => {
    const message = error instanceof Error ? error.message : String(error);
    const safeMessage = redactLogText(message);
    try {
      console.error(`[ophinion/daemon] ${context}: ${safeMessage.slice(0, 512)}`);
    } catch {
      // Console failures are contained.
    }
  };
  const runtimeLogger = createSafeLogger({
    sink: logSink,
    onError: (error) => fallbackReport(error, 'logging'),
  });
  const report = createReporter(options.onError, (error, context) => {
    runtimeLogger.error('daemon.error', error, { context });
  });
  const serverVersion = options.serverVersion ?? DEFAULT_SERVER_VERSION;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const daemonId = await loadOrCreateDaemonIdentity(dataDir, (error, context) => {
    report(error, context);
  });
  const runtimeToken = options.token ?? (await loadOrCreateRuntimeToken(dataDir));
  const authenticator = createRuntimeTokenAuthenticator(runtimeToken);

  const sequencer = new SyncSequencer();
  const delivery = createInMemorySyncDelivery({
    send: (message: SyncDeliveryMessage, source) => {
      if (source !== undefined && 'send' in source && typeof source.send === 'function') {
        source.send(message);
      }
    },
    onError: (error) => report(error, 'delivery'),
  });

  // Learning initialization restores the shared sequencer from durable journal positions before
  // any other projection allocates sync ids.
  const learning = new LearningCore({
    dataDir,
    sequencer,
    now,
    ...(options.learningPlanLimit !== undefined ? { planLimit: options.learningPlanLimit } : {}),
    ...(options.learningSnapshotEvery !== undefined
      ? { snapshotEvery: options.learningSnapshotEvery }
      : {}),
    onError: report,
  });
  await learning.init();

  const secrets = new SecretStore({
    dataDir,
    errorReporter: (error, context) => report(error, `secrets:${context}`),
  });
  await secrets.reload();
  redactLogText = (text) => redactSecrets(secrets.redact(text), [runtimeToken]);
  const configStore = new ConfigStore({
    dataDir,
    secrets,
    errorReporter: (error, context) => report(error, `config:${context}`),
  });
  await configStore.reload();
  const grants = new GrantStore({
    dataDir,
    clock: now,
    onError: (error) => report(error, 'grants'),
  });
  await grants.load();
  const permissions = new PermissionEngine({
    dataDir,
    clock: now,
    onError: (error) => report(error, 'permissions'),
  });
  await permissions.load();
  const workspaces = new WorkspaceManager({
    dataDir,
    clock: now,
    onError: (error) => report(error, 'workspaces'),
  });
  await workspaces.init();
  const taskStore = new TaskStore({
    dataDir,
    clock: now,
    reporter: (error, context) =>
      report(error, contextWithTask(`task-store:${context.operation}`, context.taskId)),
  });
  await taskStore.load();

  const providerCache = new ProviderSnapshotCache({
    dataDir,
    errorReporter: (error, context) => report(error, `provider-cache:${context}`),
  });
  await providerCache.load();
  const providerRegistry = createBuiltinProviderRegistry(
    {
      now: () => new Date(now()),
      reportError: (error, context) => report(error, `provider:${context}`),
      secretPresence: (configId, field) => secrets.hasSync(providerSecretKey(configId, field)),
      consents: () => {
        const consent = grants.getConsents();
        return { hostTools: consent.host, network: consent.network };
      },
      redact: (text) => secrets.redact(text),
      cache: providerCache,
    },
    {
      clock: now,
      reportError: (error, context) => report(error, `provider:${context}`),
      resolveSecret: async (configId, field) => {
        const value = await secrets.get(providerSecretKey(configId, field));
        return value ?? undefined;
      },
    },
  );
  const toolRegistry = new ToolRegistry();
  const pluginTools = new PluginToolRegistrar(toolRegistry);
  registerProgramAuthoringTools(toolRegistry, { learning });
  const mcp = new McpManager({
    reportError: (error, context) => report(error, `mcp:${context}`),
  });
  await preloadPersistedConfig(configStore, secrets, providerRegistry, mcp, report);
  const webConfig = await configStore.getWebConfigSnapshot();
  const webTools = new BuiltinWebTools({
    config: webConfig,
    deps: {
      fetch: (input, init) => fetch(input, init),
      secret: () => {
        try {
          return secrets.getSync(WEB_SEARCH_SECRET_KEY);
        } catch {
          return null;
        }
      },
      reportError: (error, context) => report(error, `web:${context}`),
    },
  });
  const projections = createLlmSyncProjections({
    sequencer,
    onError: (error, args) => report(error, `projection:${args.callerId ?? 'global'}`),
  });

  let routingConfig: RoutingConfig | undefined = (await configStore.getRouting()) ?? undefined;
  const refreshRoutingConfig = async (): Promise<void> => {
    routingConfig = (await configStore.getRouting()) ?? undefined;
  };

  const gatewayRef: { current: LlmGateway | undefined } = { current: undefined };
  const taskContent = new TaskContentService({
    sequencer,
    resolveTask: (taskId) => {
      const record = gatewayRef.current?.queue.getTask(taskId) ?? taskStore.get(taskId);
      if (!record) return undefined;
      return { callerId: record.callerId, status: record.status, attempts: record.attempts };
    },
    onError: (error, taskId) => report(error, contextWithTask('task-content', taskId)),
  });
  const tutor = new TutorAccessController({
    database,
    providers: providerRegistry,
    grants,
    getRoutingConfig: () => routingConfig,
    gateway: () => gatewayRef.current,
  });
  const redactText = (text: string) => taskContent.redactText(text);
  const bank = new ExerciseBank({ database, learning, redactText });
  const chatStore: ChatSessionStore = new ChatSessionStore(
    database,
    (modelId) => tutor.consentId(modelId),
    (pin) => bank.isWithdrawn(pin),
    (pin) => exercise.protected(pin),
  );
  const chat = new ChatSessionCoordinator(chatStore, taskStore, taskContent);
  const study = new StudyService({
    store: chatStore,
    learning,
    chat,
    redactText: (text) => chat.taskContent.redactText(text),
    reviewAllowed: (modelId) => tutor.consentId(modelId) !== undefined,
    widgetsAllowed: (modelId, document) => tutor.widgetsAllowed(modelId, document),
    reportError: (error, context) => report(error, context),
  });
  study.reconcileUnresolved();
  const pluginHost = new PluginHost({
    hostVersion: options.hostVersion ?? serverVersion,
    dataRoot: join(dataDir, 'plugins'),
    ...(options.pluginServices !== undefined ? { services: options.pluginServices } : {}),
    onError: (error: unknown, pluginId: string) => report(error, `plugin:${pluginId}`),
  });
  await registerFirstPartyExerciseModes(pluginHost);
  await tutor.register(
    pluginHost,
    () =>
      new TutorService({
        store: chatStore,
        study,
        learning,
        redactText: (text) => chat.taskContent.redactText(text),
        authorized: (record) => tutor.authorized(record),
        widgets: () => learningWidgets(pluginHost),
      }),
  );
  chat.setTutorCommitResolver((record) => tutor.commit(record));
  const taskMcpTokens = new TaskMcpTokenRegistry();
  const taskMcpEndpoint = new TaskMcpEndpoint({
    tokenRegistry: taskMcpTokens,
    onError: (reportError) =>
      report(
        reportError.error,
        contextWithTask(`task-mcp:${reportError.operation}`, reportError.taskId),
      ),
  });
  const serverRef: { current?: RuntimeServer } = {};
  const gateway = new LlmGateway({
    chat,
    tutor,
    redactionSecrets: [runtimeToken],
    clock: now,
    providers: providerRegistry,
    getRoutingConfig: () => routingConfig,
    grants,
    taskStore,
    permissions,
    workspace: workspaces,
    tools: toolRegistry,
    webTools,
    mcp,
    secrets,
    projections,
    taskContent,
    logSink,
    tokenRegistry: taskMcpTokens,
    mcpEndpoint: taskMcpEndpoint,
    getMcpEndpointUrl: () => mcpEndpointUrlFromAddress(serverRef.current?.address()),
    ...(options.storageRecovery !== undefined ? { storageRecovery: options.storageRecovery } : {}),
    getWebConfig: () => webTools.getConfigSnapshot(),
    onError: (error, context) =>
      report(error, contextWithTask(`gateway:${context.operation}`, context.taskId)),
  });
  gatewayRef.current = gateway;
  const modes = () => exerciseModes(pluginHost);
  const exerciseGeneration = new ExerciseGenerationService({
    database,
    gateway,
    bank,
    learning,
    consentId: (modelId) => tutor.consentId(modelId),
    redactText,
    criteria: (mode) => modes().find((entry) => entry.mode === mode)?.criteria,
  });
  const exercise = new ExerciseService({
    store: chatStore,
    chat,
    bank,
    learning,
    generation: exerciseGeneration,
    redactText,
    modes,
  });
  exercise.recover();
  const detachExercises = chat.subscribe((event) => {
    if (event.kind === 'remove') exercise.forget(event.sessionId);
  });
  chat.setStudyReconciler(() => {
    study.reconcileSafe();
    exercise.reconcilePending();
  });
  chat.setStudyPendingCheck(
    (sessionId) => study.hasPendingProjection(sessionId) || exercise.pending(sessionId),
  );
  const programGeneration = new ProgramGenerationService({
    database,
    gateway,
    chat,
    learning,
    now,
    reportError: (error, context) => report(error, `program-generation:${context}`),
  });

  const tutorProgram = new TutorProgramService({
    database,
    gateway,
    generation: programGeneration,
    store: chatStore,
    chat,
    learning,
    now,
    reportError: (error, context) => report(error, `tutor-program:${context}`),
  });
  chat.setProgramReader((sessionId) => tutorProgram.current(sessionId));
  const settingsRouter = createLlmSettingsRouter({
    chat,
    study: {
      studyAction: (args) => study.studyAction(args),
      getActiveStudyStep: async (args) => {
        exercise.reconcilePending();
        const result = await study.getActiveStudyStep(args);
        if (result.step?.exercise) result.step = exercise.project(result.step);
        return result;
      },
    },
    exercise,
    tutor: {
      get: (modelId) => tutor.get(modelId),
      set: (modelId, enabled, discoverWidgets) => tutor.set(modelId, enabled, discoverWidgets),
      removeProvider: (configId) => tutor.removeProvider(configId),
      action: (callerId, args) => tutorProgram.action(callerId, args),
    },
    configStore,
    secrets,
    registry: providerRegistry,
    grants,
    permissions,
    mcp,
    projections,
    taskStore,
    taskQueue: gateway.queue,
    submitTask: (callerId, request) => gateway.submitTask(callerId, request),
    programGeneration,
    listToolDefinitions: () => [...webTools.listTools(), ...toolRegistry.list()],
    webTools: { updateConfig: (config) => webTools.updateConfig(config) },
    logger: runtimeLogger,
    reportError: (error, context) => report(error, `settings:${context}`),
    daemonId,
  });
  await settingsRouter.initializeProjections();
  const handleSettings = async (
    request: unknown,
    caller: RuntimeConnectionIdentity,
  ): Promise<unknown> => {
    const response = await settingsRouter.handle(request, caller);
    if (response.action === 'setRouting' && response.error === null) {
      try {
        await refreshRoutingConfig();
      } catch (error) {
        report(error, 'settings:routing-cache');
      }
    }
    return response;
  };

  const shutdownHandler: { request?: () => Promise<void> } = {};
  const resolveCaller = options.connectionIdentity;
  const dispatcher: RuntimeDispatcher = createRuntimeDispatcher({
    delivery,
    handleSettings,
    onShutdown: () => shutdownHandler.request?.(),
    ...(options.maxResourceRoutes !== undefined
      ? { maxResourceRoutes: options.maxResourceRoutes }
      : {}),
    ...(options.maxTransactionRoutes !== undefined
      ? { maxTransactionRoutes: options.maxTransactionRoutes }
      : {}),
    ...(options.transactionLimits !== undefined
      ? { transactionLimits: options.transactionLimits }
      : {}),
    now,
    resolveConnectionIdentity:
      resolveCaller &&
      ((connection) => {
        const caller = resolveCaller(connection);
        return { callerId: caller.callerId, admin: isLocalAdmin(caller) };
      }),
    onError: report,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.providers,
    backend: projections.providers.backend,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.toolSources,
    backend: projections.toolSources.backend,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.toolGroups,
    backend: projections.toolGroups.backend,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.permissions,
    backend: projections.permissions.backend,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.routing,
    backend: projections.routing.backend,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.recovery,
    backend: projections.recovery.backend,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.taskContent,
    backend: taskContent,
    authorize: (args, identity) => taskContent.authorize(args.taskId, identity),
    allow: (args, identity) => taskContent.allow(args.taskId, identity),
  });

  const chatSync = createChatSync(chat, sequencer);
  dispatcher.registerResource({
    resource: llmSyncResources.chatSessions,
    backend: chatSync.sessions,
    authorize: (args, caller) =>
      authorizeChat(caller, ChatSessionsSyncArgsSchema.safeParse(args).success),
    allow: (_args, caller) => isLocalAdmin(caller),
    maxPageSize: CHAT_SESSIONS_PAGE_LIMIT_MAX,
    maxResponseBytes: CHAT_PAGE_MAX_BYTES,
  });
  dispatcher.registerResource({
    resource: llmSyncResources.chatTranscript,
    backend: chatSync.transcript,
    authorize: (args, caller) =>
      authorizeChat(caller, ChatTranscriptSyncArgsSchema.safeParse(args).success),
    allow: (_args, caller) => isLocalAdmin(caller),
    maxPageSize: CHAT_TRANSCRIPT_PAGE_LIMIT_MAX,
    maxResponseBytes: CHAT_PAGE_MAX_BYTES,
  });

  learning.register({
    registerResource: (registration) => dispatcher.registerResource(registration),
    registerTransaction: (registration) => dispatcher.registerTransaction(registration),
  });

  const server: RuntimeServer = createRuntimeServer(
    buildServerOptions(options, {
      authenticator,
      dispatcher,
      serverVersion,
      daemonId,
      endpoint,
      tcp: options.tcp ?? true,
      shutdownTimeoutMs,
      report,
      delivery,
      mcpHandler: (request, mcpOptions) => taskMcpEndpoint.handleRequest(request, mcpOptions),
    }),
  );
  serverRef.current = server;

  await gateway.recover();
  await exerciseGeneration.initialize();
  try {
    await programGeneration.initialize();
    await tutorProgram.initialize();
  } catch (error) {
    report(error, 'program-generation:initialize');
  }

  const learningService: DaemonLearningService = {
    get journalSeq() {
      return learning.journalSeq;
    },
    conceptViews: () => learning.conceptViews(),
    conceptView: (conceptId) => learning.conceptView(conceptId),
    plan: () => learning.plan(),
    studyConceptVersion: (conceptId) => learning.studyConceptVersion(conceptId),
    studyEligible: (conceptId) => learning.studyEligible(conceptId),
    studyPlan: (options) => learning.studyPlan(options),
    confirmStudyStep: (input) => learning.confirmStudyStep(input),
    studyReceipt: (stepId) => learning.studyReceipt(stepId),
  };

  const llm: DaemonLlmServices = {
    secrets,
    configStore,
    grants,
    permissions,
    workspaces,
    taskStore,
    taskQueue: gateway.queue,
    providerRegistry,
    toolRegistry,
    pluginTools,
    mcp,
    webTools,
    gateway,
    taskContent,
    projections,
    settingsRouter,
    programGeneration,
    taskMcpEndpoint,
    taskMcpTokens,
    getRoutingConfig: () => routingConfig,
  };

  const stopController = createStopController({
    database,
    detachChat: () => {
      exerciseGeneration.close();
      detachExercises();
      tutorProgram.close();
      chatSync.detach();
    },
    server,
    dispatcher,
    settingsRouter,
    learning,
    gateway,
    projections,
    taskMcpEndpoint,
    taskMcpTokens,
    providerRegistry,
    pluginHost,
    delivery,
    shutdownTimeoutMs,
    report,
  });
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  let fullStopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (fullStopPromise) return fullStopPromise;
    fullStopPromise = (async () => {
      try {
        await stopController();
      } finally {
        try {
          await removeInstanceRecord(dataDir, identity);
        } catch (error) {
          report(error, 'shutdown:instance-record');
        }
        try {
          await releaseInstanceLock(dataDir, identity);
        } catch (error) {
          report(error, 'shutdown:instance-lock');
        }
        resolveStopped();
      }
    })();
    return fullStopPromise;
  };
  shutdownHandler.request = stop;
  const start = async (): Promise<RuntimeAddress> => {
    let address: RuntimeAddress;
    try {
      address = await server.start();
    } catch (error) {
      await stop();
      throw error;
    }
    if (address.endpoint === undefined) {
      await stop();
      throw new Error('Daemon runtime started without a local IPC endpoint');
    }
    try {
      await publishInstanceRecord(dataDir, {
        pid: identity.pid,
        startedAt: identity.startedAt,
        endpoint: address.endpoint,
        serverVersion,
        desktopManaged: options.desktopManaged ?? false,
      });
    } catch (error) {
      await stop();
      throw error;
    }
    return address;
  };

  return {
    dataDir,
    sequencer,
    delivery,
    pluginHost,
    llm,
    learning: learningService,
    start,
    stop,
    whenStopped: () => stopped,
    address: () => server.address(),
    registerResource<TArgs, TSnapshot, TDelta, TLive, TPage extends SyncPageRequest>(
      registration: RegisterResourceOptions<TArgs, TSnapshot, TDelta, TLive, TPage>,
    ): void {
      dispatcher.registerResource(registration);
    },
    registerTransaction<TArgs, TIntent>(
      registration: RegisterTransactionOptions<TArgs, TIntent>,
    ): void {
      dispatcher.registerTransaction(registration);
    },
    retireSession(clientId: string): Promise<void> {
      let fenceError: unknown;
      let fenceFailed = false;
      try {
        dispatcher.retireSession(clientId);
      } catch (error) {
        fenceError = error;
        fenceFailed = true;
      }
      const durable = learning.retireSession(clientId);
      return fenceFailed
        ? durable.then(() => {
            throw fenceError;
          })
        : durable;
    },
  };
}
