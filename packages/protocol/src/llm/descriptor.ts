// Zero-Zod LLM contract. Clients, plugin hosts and CLI commands import this module at
// startup, so it must never import zod or any other runtime module. Wire schemas live in
// ./schemas.ts; error helpers live in ./errors.ts.

import type { ProgramGenerationRecord, ProgramGenerationStatus } from '../program/descriptor.js';
import type { ExerciseActivity } from './exercise.js';
import type { LearningDocument } from './learning-document.js';
import type {
  SyncCollectionDelta,
  SyncCollectionSnapshot,
  SyncRequest,
  SyncResponsePayload,
  SyncUpdatePayload,
} from '../sync/descriptor.js';

export const LLM_ID_MAX_LENGTH = 128;
export const LLM_LABEL_MAX_LENGTH = 128;
export const LLM_KEY_MAX_LENGTH = 64;
export const LLM_CALLER_ID_MAX_LENGTH = 128;
export const LLM_PURPOSE_MAX_LENGTH = 64;
export const LLM_IDEMPOTENCY_KEY_MAX_LENGTH = 128;
export const LLM_MODEL_ID_MAX_LENGTH = 200;
export const LLM_DIAGNOSTIC_MAX_LENGTH = 512;
export const LLM_TIMESTAMP_MAX_LENGTH = 64;
export const LLM_SECRET_VALUE_MAX_LENGTH = 8192;
export const LLM_SETTINGS_MAX_KEYS = 64;
export const LLM_SETTINGS_STRING_MAX_LENGTH = 4096;
export const LLM_CATALOG_MAX_MODELS = 1000;
export const LLM_MANUAL_MODELS_MAX_COUNT = 100;
export const LLM_HIDDEN_MODELS_MAX_COUNT = 1000;
export const LLM_MESSAGES_MAX_COUNT = 128;
export const LLM_MESSAGE_MAX_LENGTH = 32_000;
export const LLM_IMAGES_MAX_COUNT = 4;
export const LLM_IMAGE_BASE64_MAX_LENGTH = 2_800_000;
export const LLM_JSON_MAX_DEPTH = 16;
export const LLM_MAX_JSON_SCHEMA_NODES = 512;
export const LLM_TOOL_NAME_MAX_LENGTH = 128;
export const LLM_TOOL_DESCRIPTION_MAX_LENGTH = 2048;
export const LLM_TOOL_DEFINITIONS_MAX_COUNT = 64;
export const LLM_TOOL_CALLS_MAX_COUNT = 64;
export const LLM_TOOL_RESULT_MAX_LENGTH = 32 * 1024;
export const LLM_TOOL_PREAPPROVED_MAX_COUNT = 128;
export const LLM_TOOL_LIST_MAX_COUNT = 256;
export const LLM_TOOL_DENY_MESSAGE_MAX_LENGTH = 512;
export const LLM_PERMISSION_PREVIEW_MAX_LENGTH = 2048;
export const LLM_PERMISSION_MESSAGE_MAX_LENGTH = 512;
export const LLM_WORKSPACE_ID_MAX_LENGTH = 64;
export const LLM_MCP_ARGS_MAX_COUNT = 128;
export const LLM_MCP_ENV_KEYS_MAX_COUNT = 64;
export const LLM_MCP_TOOLS_MAX_COUNT = 256;
export const LLM_MCP_SECRETS_MAX_KEYS = 32;
export const LLM_ROUTING_MAX_PURPOSES = 64;
export const LLM_ROUTE_FALLBACK_MAX_COUNT = 8;
export const LLM_ROUTE_FALLBACK_MAX_DEPTH = 3;
export const LLM_TASK_MAX_WALL_MS = 604_800_000;
export const LLM_TASK_MAX_TOKENS = 10_000_000;
export const LLM_TASK_MAX_COST_USD = 100_000;
export const LLM_TASK_RESULT_MAX_LENGTH = 1_000_000;
export const CHAT_TITLE_MAX_LENGTH = 100;
export const CHAT_MESSAGE_MAX_BYTES = 262_144;
export const CHAT_PAGE_MAX_BYTES = 1_048_576;
export const CHAT_SESSIONS_PAGE_LIMIT_DEFAULT = 50;
export const CHAT_SESSIONS_PAGE_LIMIT_MAX = 100;
export const CHAT_TRANSCRIPT_PAGE_LIMIT_DEFAULT = 100;
export const CHAT_TRANSCRIPT_PAGE_LIMIT_MAX = 200;
export const STUDY_STEP_TITLE_MAX_LENGTH = 256;
export const STUDY_STEP_TOPIC_MAX_LENGTH = 64;
export const STUDY_STEP_PROMPT_MAX_LENGTH = LLM_MESSAGE_MAX_LENGTH;
/** Mirrors LEARNING_SELF_EXPLANATION_MAX_LENGTH; oversized answers are rejected, not truncated. */
export const STUDY_STEP_ANSWER_MAX_LENGTH = 4096;
export const STUDY_STEP_REFERENCE_MAX_LENGTH = 4096;
export const STUDY_STEP_CONCEPT_VERSION_MAX_LENGTH = LLM_ID_MAX_LENGTH;
export const STUDY_OPERATION_ID_MAX_LENGTH = LLM_ID_MAX_LENGTH;
export const TUTOR_EFFECT_TEXT_MAX_LENGTH = 4096;
export const TUTOR_ASSESSMENT_RATIONALE_MAX_LENGTH = 1024;
export const TUTOR_ASSESSMENT_MISCONCEPTION_MAX_LENGTH = 512;
export const TUTOR_PROGRAM_GOAL_MAX_LENGTH = 8000;
export const TUTOR_REVIEW_TOKEN_MAX_LENGTH = 2048;
export const TUTOR_INSTRUCTION_MAX_LENGTH = 4000;
export const LLM_ROUTE_ID_SEPARATOR = '/';
/** `encodeURIComponent` expands one config-id code unit to at most 9 characters. */
export const LLM_ROUTE_ID_MAX_LENGTH = LLM_ID_MAX_LENGTH * 9 + 1 + LLM_MODEL_ID_MAX_LENGTH;

export const BUILTIN_PROVIDER_TYPES = [
  'openai-compatible',
  'anthropic',
  'ollama',
  'claude-code',
  'codex',
  'omp',
  'pi',
  'acp',
] as const;

export const PROVIDER_STATUSES = [
  'ready',
  'unauthenticated',
  'not_installed',
  'unreachable',
  'disabled',
] as const;
export type ProviderStatus = (typeof PROVIDER_STATUSES)[number];

export const TOOL_GROUPS = ['web', 'core', 'plugin', 'mcp'] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

export const TOOL_CATEGORIES = ['web', 'shell', 'files', 'mcp', 'other'] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

export const HARNESS_PERMISSION_TIERS = ['no_tools', 'workspace', 'host'] as const;
export type HarnessPermissionTier = (typeof HARNESS_PERMISSION_TIERS)[number];

export const CALLER_GRANTS = ['llm.generate', 'llm.tools'] as const;
export type CallerGrant = (typeof CALLER_GRANTS)[number];

export const TOOL_GRANT_KINDS = ['web', 'network', 'mcp', 'core', 'plugin', 'harness'] as const;
export type ToolGrantKind = (typeof TOOL_GRANT_KINDS)[number];

export const TASK_STATUSES = [
  'queued',
  'running',
  'awaiting_permission',
  'succeeded',
  'failed',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_CONTENT_KINDS = ['text', 'reasoning'] as const;
export type TaskContentKind = (typeof TASK_CONTENT_KINDS)[number];

export const STUDY_MODES = ['recall', 'diagnostic'] as const;
export type StudyMode = (typeof STUDY_MODES)[number];

export const STUDY_REASONS = ['new', 'review', 'relearn', 'diagnostic'] as const;
export type StudyReason = (typeof STUDY_REASONS)[number];

export const STUDY_PHASES = [
  'explaining',
  'awaiting_answer',
  'discussing',
  'awaiting_assessment',
  'completed',
  'skipped',
] as const;
export type StudyPhase = (typeof STUDY_PHASES)[number];

export const STUDY_OUTCOMES = ['correct', 'partial', 'incorrect'] as const;
export type StudyOutcome = (typeof STUDY_OUTCOMES)[number];

export const STUDY_EMPTY_REASONS = [
  'no_concepts',
  'nothing_due',
  'no_reviews',
  'exhausted',
] as const;
export type StudyEmptyReason = (typeof STUDY_EMPTY_REASONS)[number];

export const STUDY_START_ACTIONS = ['learn', 'next', 'review', 'placement'] as const;
export type StudyStartAction = (typeof STUDY_START_ACTIONS)[number];

/** Wire intents for an authorized tutor turn. Legacy verb intents are rejected. */
export const TUTOR_INTENTS = ['conversation', 'response'] as const;
export type TutorIntent = (typeof TUTOR_INTENTS)[number];

/** Fixed learner-message text carried by a response turn; private answers are never sent. */
export const TUTOR_RESPONSE_TEXT = 'Answer submitted for feedback.';

export const TUTOR_EFFECT_MODES = ['explain', 'question', 'hint', 'example', 'interview'] as const;
export type TutorEffectMode = (typeof TUTOR_EFFECT_MODES)[number];

export const MCP_TRANSPORTS = ['stdio', 'http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export const MCP_SERVER_STATUSES = [
  'disabled',
  'unknown',
  'ready',
  'failed',
  'unreachable',
] as const;
export type McpServerStatus = (typeof MCP_SERVER_STATUSES)[number];

export const PERMISSION_ACTIONS = ['allow', 'deny'] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}
/** Bounded JSON Schema subset carried as a JSON object. */
export type JsonSchema = JsonObject;

export type ProviderConfigValue = string | number | boolean;

// ---------------------------------------------------------------------------
// Provider registry, configuration, capabilities and catalogs
// ---------------------------------------------------------------------------

export interface ProviderConfigOption {
  value: string;
  label: string;
}

export interface ProviderConfigFieldVisibility {
  field: string;
  equals: ProviderConfigValue;
}

interface ProviderConfigFieldBase {
  key: string;
  label: string;
  description?: string;
  required?: boolean;
  placeholder?: string;
  visibleWhen?: ProviderConfigFieldVisibility;
}

export interface ProviderTextConfigField extends ProviderConfigFieldBase {
  kind: 'text';
  defaultValue?: string;
}

export interface ProviderSecretConfigField extends ProviderConfigFieldBase {
  kind: 'secret';
}

export interface ProviderSelectConfigField extends ProviderConfigFieldBase {
  kind: 'select';
  options: ProviderConfigOption[];
  defaultValue?: string;
}

export interface ProviderToggleConfigField extends ProviderConfigFieldBase {
  kind: 'toggle';
  defaultValue?: boolean;
}

export interface ProviderNumberConfigField extends ProviderConfigFieldBase {
  kind: 'number';
  min?: number;
  max?: number;
  step?: number;
  defaultValue?: number;
}

export interface ProviderCommandConfigField extends ProviderConfigFieldBase {
  kind: 'command';
  defaultValue?: string;
}

export type ProviderConfigField =
  | ProviderTextConfigField
  | ProviderSecretConfigField
  | ProviderSelectConfigField
  | ProviderToggleConfigField
  | ProviderNumberConfigField
  | ProviderCommandConfigField;

export interface ProviderStatusInfo {
  state: ProviderStatus;
  diagnostic?: string;
}

export interface ProviderConsents {
  hostTools: boolean;
  network: boolean;
}

export interface ProviderCapabilities {
  structuredOutput: boolean;
  streaming: boolean;
  /** True when the provider stream carries displayable reasoning; absent or false means none. */
  reasoningStream?: boolean;
  vision: boolean;
  toolCalling: boolean;
  harnessTools: boolean;
  coreMcpTools: boolean;
  /** True only after a provider probe verifies an isolated tutor MCP tool channel. */
  isolatedMcpTools?: boolean;
  webTools?: boolean;
  toolCategories: ToolCategory[];
  permissionTiers: HarnessPermissionTier[];
  usageReporting: boolean;
  costReporting: boolean;
  modelDiscovery: boolean;
}

export interface ModelPricing {
  /** USD per million input tokens. */
  inputPerMillion?: number;
  /** USD per million output tokens. */
  outputPerMillion?: number;
}

export interface CatalogModel {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools: boolean;
  supportsStructuredOutput?: boolean;
  supportsVision?: boolean;
  thinkingOptions?: string[];
  pricing?: ModelPricing;
}

export interface ProviderCatalog {
  models: CatalogModel[];
  fetchedAt?: string;
  stale?: boolean;
}

export interface ProviderToolPolicy {
  enabled: boolean;
  disabledTools: string[];
}

export interface ProviderManualModel {
  id: string;
  label?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsStructuredOutput?: boolean;
  supportsVision?: boolean;
  thinkingOptions?: string[];
  pricing?: ModelPricing;
}

export interface ProviderModelCuration {
  manual: ProviderManualModel[];
  hidden: string[];
}

export interface ProviderTypeMetadata {
  type: string;
  label: string;
  configFields: ProviderConfigField[];
}

export interface ProviderTypesResult {
  types: ProviderTypeMetadata[];
  daemonId?: string;
}

export interface ProviderConfig {
  id: string;
  type: string;
  label: string;
  enabled: boolean;
  settings: Record<string, ProviderConfigValue>;
  tools: ProviderToolPolicy;
  /** Optional non-secret manual model entries and hidden discovered model ids. */
  models?: ProviderModelCuration;
  updatedAt?: string;
}

export type ProviderConfigMutation =
  | { action: 'upsert'; config: ProviderConfig }
  | { action: 'remove'; configId: string }
  | { action: 'set-secret'; configId: string; field: string; value: string }
  | { action: 'clear-secret'; configId: string; field: string };

/** Non-secret provider configuration plus status, capabilities and catalog. */
export interface ProviderConfigSnapshot extends ProviderConfig {
  status: ProviderStatusInfo;
  diagnostic?: string;
  capabilities: ProviderCapabilities;
  catalog: ProviderCatalog;
  consents: ProviderConsents;
  /** Secret field keys only; values never leave the daemon. */
  secretPresence: Record<string, boolean>;
}

export type ProviderSnapshot = ProviderConfigSnapshot;

// ---------------------------------------------------------------------------
// Tool policy, grants, definitions, calls and results
// ---------------------------------------------------------------------------

export type ToolRef =
  { kind: 'tool'; name: string } | { kind: 'mcp'; server: string; tool: string };

export interface McpToolRef {
  server: string;
  tool: string;
}

export interface ToolPolicy {
  web?: boolean;
  network?: boolean;
  mcpServers?: string[];
  mcpTools?: McpToolRef[];
  coreTools?: boolean | string[];
  pluginTools?: string[];
  harnessTier?: HarnessPermissionTier;
  preapproved: ToolRef[];
  unmatched: 'ask' | 'deny';
  denyMessage?: string;
}

export interface ToolSourceGrant {
  enabled: boolean;
  allowedTools?: string[];
  deniedTools?: string[];
}

export interface ToolGrants {
  web?: boolean;
  network?: boolean;
  mcpServers?: Record<string, ToolSourceGrant>;
  coreTools?: boolean | string[];
  pluginTools?: Record<string, ToolSourceGrant>;
  harnessTier?: HarnessPermissionTier;
  hostConsent?: boolean;
}

export interface CallerGrants {
  callerId: string;
  grants: CallerGrant[];
}

export type ToolSourceRef =
  | { kind: 'builtin-web' }
  | { kind: 'core' }
  | { kind: 'plugin'; pluginId: string }
  | { kind: 'mcp'; serverId: string }
  | { kind: 'harness' };

export interface ToolDefinition {
  /** Wire-safe alias uniquely mapped back to its source. */
  name: string;
  description: string;
  inputSchema: JsonSchema;
  source: ToolSourceRef;
  group: ToolGroup;
  category: ToolCategory;
  requiredGrant: ToolGrantKind;
  outputSchema?: JsonSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: JsonValue;
}

export interface ToolResultImage {
  dataBase64: string;
  mimeType: string;
}

export interface ToolResult {
  callId: string;
  content: string;
  isError: boolean;
  truncated?: boolean;
  image?: ToolResultImage;
  errorCode?: ToolErrorCode;
}

export interface ToolCallSummary {
  callId?: string;
  name: string;
  source: ToolSourceRef;
  category: ToolCategory;
  durationMs: number;
  status: 'succeeded' | 'failed' | 'denied' | 'cancelled';
}

// ---------------------------------------------------------------------------
// Tasks, routing and usage
// ---------------------------------------------------------------------------

export interface TaskCapabilityRequirements {
  structuredOutput?: boolean;
  vision?: boolean;
  toolCalling?: boolean;
  harnessTools?: boolean;
  coreMcpTools?: boolean;
  webTools?: boolean;
  toolCategories?: ToolCategory[];
  minContextTokens?: number;
  costReporting?: boolean;
}

export interface TaskToolRequirements {
  web?: boolean;
  network?: boolean;
  mcpServers?: string[];
  coreTools?: string[];
  pluginTools?: string[];
  categories?: ToolCategory[];
  harnessTier?: HarnessPermissionTier;
}

// Public contract name for caller-scoped workspace identifiers.
// eslint-disable-next-line sonarjs/redundant-type-aliases
export type WorkspaceId = string;

export type WorkspaceSpec = { kind: 'ephemeral' } | { kind: 'shared'; id: WorkspaceId };

export interface TaskImage {
  mimeType: string;
  dataBase64: string;
}

export interface TaskMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: TaskImage[];
  toolCallId?: string;
  name?: string;
}

export interface TaskBudget {
  maxWallMs: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxCostUsd?: number;
}

export interface TaskRoute {
  configId: string;
  model: string;
  reasoningLevel?: string;
}

/**
 * Chat session metadata carried by a chat turn submission. Ids are assigned by the client.
 * `conversation` may bind an active step with `stepId` and `revision` together; `response`
 * continues a saved answer and requires `stepId`, that answer's `revision` and the matching
 * `StudyAnswerRequest.operationId`.
 */
export interface ChatTurnTutor {
  intent: TutorIntent;
  stepId?: string;
  revision?: number;
  operationId?: string;
  /** Specialist widget ids supported by this client; omitted means none. */
  widgets?: string[];
}

export interface ChatTurn {
  sessionId: string;
  turnId: string;
  learnerMessageId: string;
  assistantMessageId: string;
  /** Encoded route id: `encodeURIComponent(configId) + '/' + model`. */
  modelId: string;
  /** True when the first committed turn creates the session record. */
  create: boolean;
  goal?: string;
  tutor?: ChatTurnTutor;
}

export interface TaskRequest {
  purpose?: string;
  messages: TaskMessage[];
  responseSchema?: JsonSchema;
  requiredCapabilities?: TaskCapabilityRequirements;
  tools?: TaskToolRequirements;
  toolPolicy?: ToolPolicy;
  workspace?: WorkspaceSpec;
  budget?: TaskBudget;
  deadlineAt?: string;
  route?: TaskRoute;
  chat?: ChatTurn;
}

export interface TaskSubmitRequest extends TaskRequest {
  idempotencyKey: string;
  purpose: string;
  budget: TaskBudget;
  deadlineAt: string;
}

export interface ToolCallsSummary {
  total: number;
  events: ToolCallSummary[];
}

export interface TaskUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  costKnown: boolean;
}

export interface TaskResult {
  text: string;
  structured?: JsonValue;
  usage: TaskUsage;
}

export interface PermissionSummary {
  requested: number;
  allowed: number;
  denied: number;
  timedOut: number;
}

export interface TaskRecord {
  id: string;
  callerId: string;
  idempotencyKey: string;
  payloadHash: string;
  purpose: string;
  request: TaskRequest;
  routeSnapshot: RouteSnapshot;
  budget: TaskBudget;
  deadlineAt: string;
  status: TaskStatus;
  attempts: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  result: TaskResult | null;
  error: LlmErrorEnvelope | null;
  usage: TaskUsage | null;
  toolCalls: ToolCallsSummary;
  permissionSummary: PermissionSummary;
  workspaceId: WorkspaceId | null;
  /** Absolute retry eligibility; absent or null means immediately eligible when queued. */
  nextAttemptAt?: string | null;
  schemaVersion: number;
}

export interface TaskSubmitResponse {
  taskId: string;
  status: TaskStatus;
  deduplicated: boolean;
}

export interface TaskQueryRequest {
  taskId: string;
}

export interface TaskQueryResponse {
  task: TaskRecord;
}

export interface TaskCancelRequest {
  taskId: string;
  /** Explicit learner Stop only; omitted or false cancellation must not commit a stopped turn. */
  chatStop?: boolean;
}

export interface TaskCancelResponse {
  taskId: string;
  status: TaskStatus;
  cancelled: boolean;
}

/** Ephemeral snapshot of a task's live assistant content and displayable reasoning. */
export interface TaskContentSnapshot {
  attempt: number;
  segment: number;
  seq: number;
  text: string;
  reasoning: string;
  status: TaskStatus;
  truncated: boolean;
}

/** One ordered increment of assistant text or displayable reasoning. */
export interface TaskContentDelta {
  attempt: number;
  segment: number;
  seq: number;
  kind: TaskContentKind;
  delta: string;
}

export interface TaskContentSyncArgs {
  taskId: string;
}

export type TaskContentSyncRequest = SyncRequest<TaskContentSyncArgs>;
export type TaskContentSyncResponse = SyncResponsePayload<TaskContentSnapshot, TaskContentDelta>;
export type TaskContentSyncUpdate = SyncUpdatePayload<TaskContentDelta>;

// ---------------------------------------------------------------------------
// Chat sessions, committed turns and synced history
// ---------------------------------------------------------------------------

/** Origin of a question presented by an authorized tutor turn. */
export interface StudyTutorRequest {
  messageId: string;
  callId: string;
  modelId: string;
  /** Normalized learning document published with the tutor presentation. */
  document?: LearningDocument;
}

/** One resumable manual or tutor-originated learning card pinned to one session. */
export interface StudyStep {
  id: string;
  sessionId: string;
  conceptId: string;
  conceptVersion: string;
  title: string;
  topic: string;
  prompt: string;
  mode: StudyMode;
  reason: StudyReason;
  phase: StudyPhase;
  revision: number;
  answer?: string;
  /** Ordered opaque option IDs for a structured response; daemon derives `answer`. */
  selection?: string[];
  revealed: boolean;
  /** Present only after `revealed` is true; omitted identifies a missing reference. */
  reference?: string;
  outcome?: StudyOutcome;
  syncId?: number;
  readOnly?: boolean;
  /** Present on a tutor-presented question across revisions and read-only fork copies. */
  tutorRequest?: StudyTutorRequest;
  /** Interactive exercise container; mutually exclusive with `tutorRequest`. */
  exercise?: ExerciseActivity;
}

export interface StudyStartRequest {
  sessionId: string;
  operationId: string;
  kind: 'start';
  action: StudyStartAction;
  conceptId?: string;
  modelId?: string;
  reasoningLevel?: string;
}

interface StudyStepActionBase {
  sessionId: string;
  operationId: string;
  stepId: string;
  revision: number;
}

export interface StudyAnswerRequest extends StudyStepActionBase {
  kind: 'answer';
  answer: string;
  /** Ordered opaque option IDs; `answer` is empty when selection is present. */
  selection?: string[];
  /** Encoded route id explicitly selected for paid review; omitted never requests paid review. */
  reviewModelId?: string;
}

export interface StudyRevealRequest extends StudyStepActionBase {
  kind: 'reveal';
}

export interface StudySkipRequest extends StudyStepActionBase {
  kind: 'skip';
}

export interface StudyConfirmRequest extends StudyStepActionBase {
  kind: 'confirm';
  outcome: StudyOutcome;
}

export interface StudyBeginRequest extends StudyStepActionBase {
  kind: 'begin';
}

export type StudyAction =
  | StudyStartRequest
  | StudyAnswerRequest
  | StudyRevealRequest
  | StudySkipRequest
  | StudyConfirmRequest
  | StudyBeginRequest;

export interface StudyResult {
  step?: StudyStep;
  session?: ChatSessionSummary;
  empty?: StudyEmptyReason;
}

export interface GetActiveStudyStepArgs {
  sessionId?: string;
}

export type TutorProgramAction =
  | ({ sessionId: string; messageId: string } & { kind: 'generate' })
  | ({
      sessionId: string;
      messageId: string;
    } & { kind: 'review' | 'reject' | 'cancel'; generationId: string })
  | ({
      sessionId: string;
      messageId: string;
    } & { kind: 'apply'; generationId: string; reviewToken: string })
  | ({
      sessionId: string;
      messageId: string;
    } & { kind: 'revise'; generationId: string; instruction: string; operationId: string })
  | ({
      sessionId: string;
      messageId: string;
    } & { kind: 'retry'; generationId: string; operationId: string });

export interface TutorProgramReview {
  program: TutorProgram;
  record: ProgramGenerationRecord;
  reviewToken?: string;
}

export interface TutorAccess {
  enabled: boolean;
  available: boolean;
  reason?: string;
  /** Explicit per-model discovery grant for specialist widgets. */
  discoverWidgets?: boolean;
  /** Granted compatible server widget ids; omitted when none are available. */
  widgets?: string[];
}

export interface GetTutorAccessArgs {
  modelId: string;
}

export interface SetTutorAccessArgs {
  modelId: string;
  enabled: boolean;
  discoverWidgets?: boolean;
}

export interface ChatSessionSummary {
  id: string;
  title: string;
  /** Encoded route id: `encodeURIComponent(configId) + '/' + model`. */
  modelId?: string;
  reasoningLevel?: string;
  goal?: string;
  contextUsedTokens?: number;
  activeStepId?: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  busy: boolean;
}

interface ChatMessageBase {
  id: string;
  turnId: string;
  seq: number;
  text: string;
  createdAt: string;
  truncated?: boolean;
}

export interface ChatLearnerMessage extends ChatMessageBase {
  role: 'learner';
  status?: never;
}

export interface TutorProgramEffect {
  kind: 'program';
  goal: string;
}

export interface TutorPresentEffect {
  kind: 'present';
  stepId: string;
  revision: number;
  mode: TutorEffectMode;
  text: string;
  example?: string;
  question?: string;
  assisted: boolean;
}

export interface TutorAssessmentEffect {
  kind: 'assessment';
  stepId: string;
  revision: number;
  outcome: StudyOutcome;
  rationale: string;
  misconception?: string;
  assisted: boolean;
}

export type TutorEffect = TutorProgramEffect | TutorPresentEffect | TutorAssessmentEffect;

export interface ChatAssistantMessage extends ChatMessageBase {
  role: 'assistant';
  status?: 'stopped';
  tutor?: TutorEffect;
}

export interface ChatStudyMessage extends ChatMessageBase {
  role: 'study';
  step: StudyStep;
  status?: never;
}

export type ChatMessage = ChatLearnerMessage | ChatAssistantMessage | ChatStudyMessage;
export type ChatTextMessage = ChatLearnerMessage | ChatAssistantMessage;

export interface ChatSessionsSnapshot {
  sessions: ChatSessionSummary[];
  hasOlder: boolean;
  truncated?: boolean;
}

export interface ChatTranscriptSnapshot {
  session: ChatSessionSummary;
  messages: ChatMessage[];
  activeStep?: StudyStep;
  program?: TutorProgram;
  hasOlder: boolean;
  truncated?: boolean;
}

export interface TutorProgram {
  sessionId: string;
  messageId: string;
  generationId: string;
  status: ProgramGenerationStatus;
  updatedAt: string;
}

export type ChatSessionsEvent =
  { kind: 'upsert'; session: ChatSessionSummary } | { kind: 'remove'; sessionId: string };

export type ChatTranscriptEvent =
  | { kind: 'append'; session: ChatSessionSummary; messages: ChatTextMessage[] }
  | { kind: 'study'; session: ChatSessionSummary; message: ChatStudyMessage }
  | { kind: 'program'; session: ChatSessionSummary; program: TutorProgram }
  | { kind: 'remove'; sessionId: string };

export type ChatSessionsSyncArgs = Record<string, never>;

export interface ChatTranscriptSyncArgs {
  sessionId: string;
}

export type ChatSessionsSyncRequest = SyncRequest<ChatSessionsSyncArgs>;
export type ChatSessionsSyncResponse = SyncResponsePayload<ChatSessionsSnapshot, ChatSessionsEvent>;
export type ChatSessionsSyncUpdate = SyncUpdatePayload<ChatSessionsEvent>;
export type ChatTranscriptSyncRequest = SyncRequest<ChatTranscriptSyncArgs>;
export type ChatTranscriptSyncResponse = SyncResponsePayload<
  ChatTranscriptSnapshot,
  ChatTranscriptEvent
>;
export type ChatTranscriptSyncUpdate = SyncUpdatePayload<ChatTranscriptEvent>;

export interface ChatSessionUpdate {
  sessionId: string;
  modelId: string;
  reasoningLevel?: string;
  goal?: string | null;
}

export interface ChatSessionFork {
  sessionId: string;
  messageId: string;
}

export interface ChatSessionDelete {
  sessionId: string;
}

export interface ChatSessionDeleteResult {
  sessionId: string;
}

export interface Route {
  configId: string;
  model?: string;
  toolPolicy?: ToolPolicy;
  fallback?: Route[];
}

export interface RouteFallbackSnapshot {
  configId: string;
  providerType: string;
  model: string;
}

export interface RouteSnapshot {
  configId: string;
  providerType: string;
  model: string;
  toolPolicy: ToolPolicy;
  workspaceId?: WorkspaceId | null;
  fallbacks: RouteFallbackSnapshot[];
  /** Route key resolved at submission; recovered tasks keep route-scoped grants. */
  routeKey?: string;
}

export interface SpendingCapConfig {
  period: 'daily';
  capUsd: number;
}

export interface RoutingConfig {
  defaultRoute: Route;
  purposes: Record<string, Route>;
  spendingCap?: SpendingCapConfig;
  updatedAt?: string;
}

/** Storage/recovery health projected to clients when task persistence degrades. */
export interface LlmRecoveryStatus {
  state: 'ready' | 'degraded';
  admissionPaused: boolean;
  reason?: string;
  operation?: string;
  taskId?: string;
  pendingTransitions: number;
  pendingPermissionWrites: number;
  pendingUsageSettlements?: number;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Permissions and tool groups
// ---------------------------------------------------------------------------

export type PermissionSource = ToolSourceRef['kind'];

export interface PermissionRequest {
  id: string;
  taskId: string;
  callerId?: string;
  source: PermissionSource;
  tool: ToolRef;
  wireName?: string;
  category?: ToolCategory;
  /** Bounded sanitized arguments preview; never carries secrets. */
  argumentsPreview?: string;
  argumentsTruncated?: boolean;
  actions: PermissionAction[];
  createdAt: string;
  expiresAt: string;
}

export interface PermissionResponse {
  requestId: string;
  decision: PermissionAction;
  message?: string;
  scope?: 'once' | 'task' | 'route';
}

export interface PermissionResolution {
  requestId: string;
  taskId: string;
  decision: PermissionAction;
  message?: string;
  resolvedAt: string;
}

export interface ToolGroupsSettings {
  enabled: boolean;
  groups: Record<ToolGroup, boolean>;
}

export interface ToolGroupState {
  group: ToolGroup;
  enabled: boolean;
  toolCount: number;
}

export interface ToolGroupsMeta {
  enabled: boolean;
}

export interface PermissionSyncMeta {
  pendingCount: number;
}

export interface SetToolsEnabledRequest {
  enabled: boolean;
}

export interface SetToolGroupRequest {
  group: ToolGroup;
  enabled: boolean;
}

// ---------------------------------------------------------------------------
// MCP servers and built-in web tools
// ---------------------------------------------------------------------------

export interface McpToolFilter {
  allow?: string[];
  deny?: string[];
}

interface McpServerConfigBase {
  id: string;
  label: string;
  enabled: boolean;
  filter?: McpToolFilter;
}

export interface McpStdioServerConfig extends McpServerConfigBase {
  transport: 'stdio';
  command: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
}

export interface McpHttpServerConfig extends McpServerConfigBase {
  transport: 'http';
  url: string;
  headerNames: string[];
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export type McpServerMutation =
  | { action: 'upsert'; server: McpServerConfig; secretValues?: Record<string, string> }
  | { action: 'remove'; serverId: string }
  | { action: 'set-secret'; serverId: string; key: string; value: string }
  | { action: 'clear-secret'; serverId: string; key: string };

export interface McpToolInfo {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface McpServerCatalog {
  serverId: string;
  tools: McpToolInfo[];
  refreshedAt: string;
  stale: boolean;
}

interface McpServerSnapshotBase extends McpServerConfigBase {
  status: McpServerStatus;
  diagnostic?: string;
  catalogStale: boolean;
  tools: McpToolInfo[];
  /** Secret keys only; values never leave the daemon. */
  secretPresence: Record<string, boolean>;
}

export interface McpStdioServerSnapshot extends McpServerSnapshotBase {
  transport: 'stdio';
  command: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
}

export interface McpHttpServerSnapshot extends McpServerSnapshotBase {
  transport: 'http';
  url: string;
  headerNames: string[];
}

export type McpServerSnapshot = McpStdioServerSnapshot | McpHttpServerSnapshot;

export interface WebSearchBackend {
  endpoint: string;
  method?: 'GET' | 'POST';
  resultsPath?: string;
  apiKeyHeader?: string;
}

export interface WebConfigUpdate {
  allowPrivateNetwork?: boolean;
  search?: WebSearchBackend | null;
  /** Write-only search backend secret; `null` clears it. */
  searchSecret?: string | null;
}

export interface WebConfigSnapshot {
  allowPrivateNetwork: boolean;
  search: WebSearchBackend | null;
  secretPresent: boolean;
  maxResultBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Sync projections
// ---------------------------------------------------------------------------

export interface LlmSyncArgs {
  /** Caller scope of a partition; omitted means the daemon-global `global` partition. */
  callerId?: string;
}

export interface WebToolSourceSnapshot {
  id: 'web';
  kind: 'builtin-web';
  config: WebConfigSnapshot;
}

export interface McpToolSourceSnapshot {
  id: string;
  kind: 'mcp';
  server: McpServerSnapshot;
}

export interface CatalogToolSourceSnapshot {
  id: string;
  kind: 'core' | 'plugin';
  pluginId?: string;
  enabled: boolean;
  tools: ToolDefinition[];
}

export type ToolSourceSnapshot =
  WebToolSourceSnapshot | McpToolSourceSnapshot | CatalogToolSourceSnapshot;

export type LlmProvidersSnapshot = SyncCollectionSnapshot<ProviderConfigSnapshot>;
export type LlmProvidersDelta = SyncCollectionDelta<ProviderConfigSnapshot>;
export type LlmToolSourcesSnapshot = SyncCollectionSnapshot<ToolSourceSnapshot>;
export type LlmToolSourcesDelta = SyncCollectionDelta<ToolSourceSnapshot>;
export type LlmToolGroupsSnapshot = SyncCollectionSnapshot<ToolGroupState, ToolGroupsMeta>;
export type LlmToolGroupsDelta = SyncCollectionDelta<ToolGroupState, ToolGroupsMeta>;
export type LlmPermissionsSnapshot = SyncCollectionSnapshot<PermissionRequest, PermissionSyncMeta>;
export type LlmPermissionsDelta = SyncCollectionDelta<PermissionRequest, PermissionSyncMeta>;
export type LlmRoutingSnapshot = SyncCollectionSnapshot<RoutingConfig>;
export type LlmRoutingDelta = SyncCollectionDelta<RoutingConfig>;
export type LlmRecoverySnapshot = SyncCollectionSnapshot<LlmRecoveryStatus>;
export type LlmRecoveryDelta = SyncCollectionDelta<LlmRecoveryStatus>;
export type LlmTaskContentSnapshot = TaskContentSnapshot;
export type LlmTaskContentDelta = TaskContentDelta;
export type LlmChatSessionsSnapshot = ChatSessionsSnapshot;
export type LlmChatTranscriptSnapshot = ChatTranscriptSnapshot;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type LlmErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'conflict'
  | 'not_found'
  | 'queue_full'
  | 'unsupported'
  | 'provider_not_configured'
  | 'provider_config_invalid'
  | 'no_compatible_provider'
  | 'workspace_limit'
  | 'llm_auth_failed'
  | 'llm_rate_limited'
  | 'llm_unavailable'
  | 'llm_timeout'
  | 'llm_budget_exhausted'
  | 'llm_invalid_output'
  | 'llm_cancelled'
  | 'llm_tool_limit'
  | 'llm_permission_timeout'
  | 'llm_interrupted'
  | 'provider_protocol_error'
  | 'permission_denied'
  | 'too_large'
  | 'tool_unavailable'
  | 'tool_timeout'
  | 'internal';

export type ToolErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'permission_denied'
  | 'not_found'
  | 'too_large'
  | 'unsupported'
  | 'tool_unavailable'
  | 'tool_timeout'
  | 'internal';

export type LlmErrorDetailValue = string | number | boolean | null;
export type LlmErrorDetails = Record<string, LlmErrorDetailValue>;

export interface LlmErrorEnvelope {
  code: LlmErrorCode;
  message: string;
  retryable: boolean;
  domainCode?: string;
  details?: LlmErrorDetails;
}
