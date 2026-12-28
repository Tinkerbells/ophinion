import { randomUUID } from 'node:crypto';
import {
  FIRST_PARTY_LEARNING_WIDGETS,
  learningWidgetPoint,
  learningWidgetReference,
  learningWidgets,
  type PluginHost,
} from '@ophinion/plugin-host';
import {
  decodeEncodedRouteId,
  type ChatTurn,
  type LearningDocument,
  type RoutingConfig,
  type TaskRecord,
  type TutorAccess,
} from '@ophinion/protocol/llm';
import type { DaemonDatabase, SchemaModule } from '../database/index.js';
import { GatewayError } from './errors.js';
import type { LlmGateway, TutorGateway } from './gateway.js';
import {
  narrowTutorToolNames,
  TUTOR_DISCOVERY_TOOL_NAMES,
  TUTOR_TOOL_NAMES,
  type GrantStore,
} from './grants.js';
import type { ProviderRegistry } from './registry.js';
import { routeKeyForPurpose, supportsTutorToolExecution } from './routing.js';
import { LOCAL_RUNTIME_CALLER_ID } from './settings.js';
import type { TutorService } from './tutor-service.js';

export const tutorAccessModule: SchemaModule = {
  name: 'tutor-access',
  migrations: [
    {
      up: (sql) =>
        sql.exec(`
    CREATE TABLE tutor_access (
      model_id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL,
      provider_fingerprint TEXT NOT NULL
    ) STRICT;
  `),
    },
    {
      // Lesson consent grants the expanded conversation and answer-sharing permissions instead of
      // inheriting the retired tutor opt-ins; the pre-upgrade backup keeps those rows readable.
      breaking: true,
      up: (sql) =>
        sql.exec(`
    DROP TABLE tutor_access;
    CREATE TABLE tutor_lesson_consent (
      model_id TEXT PRIMARY KEY,
      config_id TEXT NOT NULL,
      provider_fingerprint TEXT NOT NULL,
      consent_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope = 'lesson')
    ) STRICT;
  `),
    },
    {
      up: (sql) =>
        sql.exec(`
        ALTER TABLE tutor_lesson_consent ADD COLUMN discover_widgets INTEGER
          CHECK (discover_widgets IN (0, 1));
      `),
    },
  ],
};

const pluginId = 'ai-tutor';
const tutorPoint = { name: 'learning.tutor' };

interface TutorAccessDeps {
  database: DaemonDatabase;
  providers: ProviderRegistry;
  grants: GrantStore;
  getRoutingConfig(): RoutingConfig | undefined;
  gateway(): LlmGateway | undefined;
}

interface LessonAccess {
  enabled: boolean;
  available: boolean;
  reason?: string;
  consentId?: string;
  discovery?: boolean;
  widgetsAllowed?: boolean;
}

function unavailable(reason: string): LessonAccess {
  return { available: false, enabled: false, reason };
}

/** A local, model-specific opt-in. Neither the plugin nor the model receives a general tool grant. */
export class TutorAccessController implements TutorGateway {
  private contribution?: TutorService;
  private host?: PluginHost;

  constructor(private readonly deps: TutorAccessDeps) {}

  async register(host: PluginHost, create: () => TutorService): Promise<void> {
    let activated: TutorService | undefined;
    await host.installBuiltin(
      {
        id: pluginId,
        name: 'AI tutor',
        version: '1.0.0',
        requirements: { ophinion: '*' },
        capabilities: [],
        entries: { server: 'tutor-service.js' },
      },
      {
        activate: (context) => {
          const service = create();
          context.contribute(tutorPoint, 'study', service);
          for (const widget of FIRST_PARTY_LEARNING_WIDGETS) {
            context.contribute(learningWidgetPoint, widget.name.toLowerCase(), widget);
          }
          activated = service;
          context.signal.addEventListener(
            'abort',
            () => {
              activated = undefined;
              this.contribution = undefined;
            },
            { once: true },
          );
          return async () => {
            await this.deps.gateway()?.revokeTutorTasks();
          };
        },
      },
    );
    this.host = host;
    host.subscribe(() => {
      this.contribution = host
        .getContributions<TutorService>(tutorPoint)
        .find(
          (entry) =>
            entry.pluginId === pluginId && entry.id === 'study' && entry.value === activated,
        )?.value;
    });
    await host.enable(pluginId);
  }

  private allowedNames(disabledTools: string[], discovery: boolean | undefined, taskId?: string) {
    const routing = this.deps.getRoutingConfig();
    const key = routing ? routeKeyForPurpose(routing, 'chat') : 'default';
    const route = key === 'chat' ? routing?.purposes?.chat : routing?.defaultRoute;
    return narrowTutorToolNames(
      [
        route?.toolPolicy?.coreTools,
        this.deps.grants.getRouteGrants(key).coreTools,
        taskId ? this.deps.grants.getTaskGrants(taskId).coreTools : undefined,
      ],
      disabledTools,
      discovery,
    );
  }

  private resolveLesson(modelId: string): LessonAccess {
    if (!this.contribution) return unavailable('The tutor plugin is disabled.');
    const route = decodeEncodedRouteId(modelId);
    if (!route) return unavailable('Choose a model to use the tutor.');
    const { providers, grants } = this.deps;
    const config = providers.getConfig(route.configId);
    if (!config?.enabled) return unavailable('Choose an enabled provider.');
    if (!config.tools.enabled)
      return unavailable('Enable provider tools in Models to use the tutor.');
    const catalog = providers.getCatalog(config.id);
    const model = catalog.models.find((entry) => entry.id === route.model);
    const capabilities = providers.getCapabilities(config.id, catalog);
    if (!model || !supportsTutorToolExecution(config.type, capabilities, model)) {
      return unavailable(
        'This model cannot isolate tutor tools. Use plain chat or study manually.',
      );
    }
    if (!grants.hasCallerGrant(LOCAL_RUNTIME_CALLER_ID, 'llm.generate')) {
      return unavailable('Allow chat in Models before enabling the tutor.');
    }
    const consent = this.consent(modelId, config.id);
    const names = this.allowedNames(config.tools.disabledTools, consent?.discovery);
    if (!TUTOR_TOOL_NAMES.some((name) => names.includes(name)))
      return unavailable('Tutor tools are disabled for this route.');
    if (!consent) return { available: true, enabled: false };
    return {
      available: true,
      enabled: true,
      consentId: consent.id,
      discovery: consent.discovery,
      widgetsAllowed:
        names.includes('learning.present') &&
        TUTOR_DISCOVERY_TOOL_NAMES.every((name) => names.includes(name)),
    };
  }

  get(modelId: string): TutorAccess {
    const { enabled, available, reason, discovery, widgetsAllowed } = this.resolveLesson(modelId);
    const access: TutorAccess = { available, enabled };
    if (reason) access.reason = reason;
    if (widgetsAllowed || discovery) access.discoverWidgets = true;
    if (widgetsAllowed && this.host) {
      const widgets = learningWidgets(this.host);
      if (widgets.length) access.widgets = widgets.map(learningWidgetReference);
    }
    return access;
  }

  private consent(modelId: string, configId: string) {
    const fingerprint = this.deps.providers.getFingerprint(configId);
    if (fingerprint === undefined) return undefined;
    const row = this.deps.database.read((sql) =>
      sql.get<{ id: string; discovery: number | null }>(
        `SELECT consent_id AS id, discover_widgets AS discovery FROM tutor_lesson_consent
         WHERE model_id = ? AND provider_fingerprint = ?`,
        modelId,
        fingerprint,
      ),
    );
    if (!row) return undefined;
    return { id: row.id, discovery: row.discovery === null ? undefined : row.discovery === 1 };
  }

  discoveryGranted(modelId: string): boolean | undefined {
    const route = decodeEncodedRouteId(modelId);
    return route ? this.consent(modelId, route.configId)?.discovery : undefined;
  }

  widgetsAllowed(modelId: string, document: LearningDocument): boolean {
    if (!this.host || !this.resolveLesson(modelId).widgetsAllowed) return false;
    const kinds = new Map(
      learningWidgets(this.host).map((widget) => [learningWidgetReference(widget), widget.kind]),
    );
    return document.blocks.every(
      (block) =>
        !('widget' in block) || kinds.get(learningWidgetReference(block.widget)) === block.kind,
    );
  }

  async set(modelId: string, enabled: boolean, discoverWidgets?: boolean): Promise<TutorAccess> {
    const { database, providers } = this.deps;
    if (!enabled) {
      database.write((sql) =>
        sql.run('DELETE FROM tutor_lesson_consent WHERE model_id = ?', modelId),
      );
      await this.deps.gateway()?.revokeTutorTasks((task) => task.request.chat?.modelId === modelId);
      return this.get(modelId);
    }
    const access = this.resolveLesson(modelId);
    if (!access.available) throw new GatewayError({ code: 'unsupported', message: access.reason! });
    const { configId } = decodeEncodedRouteId(modelId)!;
    const fingerprint = providers.getFingerprint(configId)!;
    const consentId = randomUUID();
    database.write((sql) =>
      sql.run(
        `INSERT INTO tutor_lesson_consent
           (model_id, config_id, provider_fingerprint, consent_id, scope, discover_widgets)
       VALUES (?, ?, ?, ?, 'lesson', ?)
       ON CONFLICT(model_id) DO UPDATE SET
         provider_fingerprint = excluded.provider_fingerprint,
         discover_widgets = CASE
           WHEN tutor_lesson_consent.provider_fingerprint = excluded.provider_fingerprint
           THEN coalesce(excluded.discover_widgets, tutor_lesson_consent.discover_widgets)
           ELSE excluded.discover_widgets
         END,
         consent_id = CASE
           WHEN tutor_lesson_consent.provider_fingerprint = excluded.provider_fingerprint
           THEN tutor_lesson_consent.consent_id
           ELSE excluded.consent_id
         END`,
        modelId,
        configId,
        fingerprint,
        consentId,
        discoverWidgets === undefined ? null : Number(discoverWidgets),
      ),
    );
    if (discoverWidgets === false) {
      await this.deps.gateway()?.revokeTutorTasks((task) => {
        const tools = task.routeSnapshot.toolPolicy.coreTools;
        return (
          task.request.chat?.modelId === modelId &&
          Array.isArray(tools) &&
          TUTOR_DISCOVERY_TOOL_NAMES.some((name) => tools.includes(name))
        );
      });
    }
    return this.get(modelId);
  }

  /** Current lesson consent identity for an enabled model; renewed when the endpoint changes. */
  consentId(modelId: string): string | undefined {
    return this.resolveLesson(modelId).consentId;
  }

  async removeProvider(configId: string): Promise<void> {
    const { changes } = this.deps.database.write((sql) =>
      sql.run('DELETE FROM tutor_lesson_consent WHERE config_id = ?', configId),
    );
    if (changes)
      await this.deps
        .gateway()
        ?.revokeTutorTasks((task) => task.routeSnapshot.configId === configId);
  }

  allowed(callerId: string, chat: ChatTurn): boolean {
    return (
      callerId === LOCAL_RUNTIME_CALLER_ID &&
      !!chat.tutor &&
      this.resolveLesson(chat.modelId).enabled
    );
  }

  authorized(record: TaskRecord): boolean {
    const chat = record.request.chat;
    if (
      !this.contribution ||
      !chat?.tutor ||
      record.callerId !== LOCAL_RUNTIME_CALLER_ID ||
      !this.deps.grants.hasCallerGrant(record.callerId, 'llm.generate')
    )
      return false;
    const { configId, model, toolPolicy } = record.routeSnapshot;
    if (
      chat.modelId !== `${encodeURIComponent(configId)}/${model}` ||
      !Array.isArray(toolPolicy.coreTools)
    )
      return false;
    const config = this.deps.providers.getConfig(configId);
    const consent = this.consent(chat.modelId, configId);
    if (!config?.enabled || !config.tools.enabled || !consent) return false;
    if (chat.tutor.intent === 'response') {
      const operationId = chat.tutor.operationId;
      const fingerprint = this.deps.providers.getFingerprint(configId);
      if (operationId === undefined || fingerprint === undefined) return false;
      const bound = this.deps.database.read((sql) =>
        sql.get(
          `SELECT 1 AS present
          FROM chat_study_operations AS o
          JOIN tutor_lesson_consent AS c ON c.consent_id = o.review_consent_id
          WHERE o.session_id = ? AND o.operation_id = ?
            AND c.model_id = ? AND c.provider_fingerprint = ?`,
          chat.sessionId,
          operationId,
          chat.modelId,
          fingerprint,
        ),
      );
      if (bound === undefined) return false;
    }
    const names = this.allowedNames(config.tools.disabledTools, consent.discovery, record.id);
    return (
      toolPolicy.coreTools.length > 0 && toolPolicy.coreTools.every((name) => names.includes(name))
    );
  }

  private requireService(record: TaskRecord): TutorService {
    if (!this.contribution || !this.authorized(record)) {
      throw new GatewayError({ code: 'unauthorized', message: 'Tutor access has been withdrawn.' });
    }
    return this.contribution;
  }

  prepare(record: TaskRecord) {
    return this.requireService(record).prepare(record);
  }
  tools(record: TaskRecord) {
    return this.requireService(record).tools(record);
  }
  commit(record: TaskRecord) {
    return this.authorized(record) ? this.contribution?.commit(record) : undefined;
  }
  discard(taskId: string) {
    this.contribution?.discard(taskId);
  }
}
