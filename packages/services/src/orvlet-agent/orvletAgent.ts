import type { BackgroundBashOutputResult, SessionDebugSnapshot } from "@orvlet/shared";
/* eslint-disable max-lines -- Orvlet agent service interfaces are centralized to declare protocol/session/workspace methods; splitting them would increase the migration cost of service descriptors. */
import type { Event, IDisposable } from "@orvlet/rpc";
import type { TaskBundleReceipt } from "@orvlet/shared/task-bundle";
import type { AuditListParams, AuditListResult, AuditVerifyResultWire } from "@orvlet/shared/audit-log";
import type { CommandDryRunResult } from "@orvlet/shared/command-dry-run";
import type {
  ChangeReviewFile,
  ChangeReviewReviewer,
  ChangeReviewProgress,
  ChangeReviewResult,
} from "@orvlet/shared/change-review";
import type {
  RoomTurnApprovalParams,
  RoomTurnParams,
  RoomTurnProgress,
  RoomTurnResult,
} from "@orvlet/shared/model-rooms";
import { ServiceChannels } from "@orvlet/shared";
import type { AppUsageRange, AppUsageSnapshot, OrvletTaskTokenUsageResult } from "@orvlet/shared";
import type {
  OrvletPermissionRulesGetResult,
  OrvletPermissionRulesTestResult,
  ArtifactReviewPolicy,
  OrvletApprovalScopePreviewParams,
  OrvletApprovalScopePreviewResult,
  OrvletCodeSearchParams,
  OrvletCodeSearchResult,
  OrvletPermissionRulesUpdateResult,
  OrvletExtensionsListResult,
  OrvletExtensionsWidgetsResult,
  OrvletExtensionsTestResult,
  OrvletExtensionsUpdateResult,
  OrvletProjectPermissionRules,
} from "@orvlet/shared";
import type { OrvletAutomation, OrvletAutomationRun } from "@orvlet/shared";
import type {
  OrvletStorageStartupState,
  OrvletDeliveryKind,
  OrvletAgentMcpServer,
  OrvletBackgroundTurnAttribution,
  TraceId,
  OrvletSessionCompactResult,
  OrvletSessionGoalAction,
  OrvletSessionGoalResult,
  OrvletMessageWithParts,
  ModelSelection,
  OrvletSessionImportHistory,
  OrvletPermissionRequestParams,
  OrvletProcessChildProcess,
  OrvletMcpListResult,
  OrvletPluginsListResult,
  OrvletPluginsOverviewResult,
  OrvletPluginsMarketplaceMutationResult,
  OrvletPluginsInstallResult,
  OrvletPluginsReferenceCatalogResult,
  OrvletSkillsReferenceCatalogResult,
  OrvletWorkflowsDeleteResult,
  OrvletWorkflowsGetResult,
  OrvletWorkflowsListResult,
  OrvletWorkflowsMoveResult,
  OrvletWorkflowsCheckResult,
  OrvletWorkflowsGetVersionResult,
  OrvletWorkflowsRestoreVersionResult,
  OrvletWorkflowsSaveResult,
  OrvletWorkflowsVersionsResult,
  OrvletWorkflowsRunsResult,
  OrvletWorkflowsUpdateMetaResult,
  OrvletPluginsUninstallResult,
  OrvletPluginsRestoreBuiltinResult,
  OrvletPluginsConfigureResult,
  OrvletPluginsDescribeResult,
  OrvletPluginsValidateResult,
  OrvletPluginsSetEnabledResult,
  OrvletPluginsCancelOperationResult,
  OrvletProviderTestModelConnectivityParams,
  OrvletProviderTestModelConnectivityResult,
  OrvletUserInputRequestParams,
  OrvletUserInputResponse,
  OrvletSessionEvent,
  OrvletSessionInfo,
  OrvletSessionMode,
  OrvletSessionPersistence,
  OrvletSessionSendResult,
  OrvletSessionRequestRuntimePreferencesParams,
  OrvletSessionRuntimePreferencesResult,
  OrvletSessionStateSnapshot,
  OrvletSessionSubagentsResult,
  OrvletStateUpdatedNotification,
  OrvletTaskClientMode,
  OrvletBrowserAmbientContext,
  OrvletWorkspacePresentation,
  OrvletWorkspaceGenerateTextResult,
  OrvletWorkspaceGenerateTextParams,
  OrvletWorkspaceHookTrustGrantResult,
} from "@orvlet/shared";
import type {
  ClientHello,
  CommandAck,
  CommandEnvelope,
  CommandKey,
  CommandsQueryResult,
  ConversationTopicWireCandidate,
  ConversationRowTarget,
  HelloMessage,
  SessionsIndexTopicWireCandidate,
  V4AttachmentBeginResult,
  V4AttachmentChunkResult,
  V4AttachmentCommitResult,
  V4AttachmentPreviewSourceResult,
  V4AttachmentReadResult,
  V4ConversationAttachmentReadResult,
  V4ConversationAttachmentStatResult,
  V4ConnectionFlowState,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
  V4ConversationCheckpointsResult,
  V4ConversationCheckpointFileStateResult,
  V4ConversationCheckpointRestorePreviewResult,
  V4ConversationPlansResult,
  V4ConversationWorkflowRunEventsResult,
  V4ConversationWorkflowRunArtifactDataResult,
  V4ConversationWorkflowRunArtifactReadResult,
  V4ConversationWorkflowRunArtifactsResult,
  V4ConversationWorkflowRunNodeResultResult,
  V4ConversationWorkflowRunWorkspaceResult,
  V4ConversationWorkflowRunsResult,
  V4ConversationRowsRangeResult,
  V4ConversationResyncResult,
  V4ConversationSubscribeResult,
  V4SessionsIndexSubscribeResult,
  V4WorkspaceConfigSubscribeResult,
  WorkspaceConfigTopicWireCandidate,
} from "@orvlet/shared/orvlet-protocol-v4";
import { createServiceDescriptor } from "../descriptors.js";

export * from "./orvletAgentPluginParams.js";
export * from "./orvletAgentWorkflowParams.js";
import type {
  OrvletAgentAddPluginMarketplaceParams,
  OrvletAgentAutomationIdParams,
  OrvletAgentCancelPluginOperationParams,
  OrvletAgentConfigurePluginParams,
  OrvletAgentResetPluginConfigParams,
  OrvletAgentCreateAutomationParams,
  OrvletAgentDeleteAutomationRunParams,
  OrvletAgentDescribePluginParams,
  OrvletAgentInstallPluginParams,
  OrvletAgentListMcpServerStatusesParams,
  OrvletAgentPluginViewParams,
  OrvletAgentPluginReferenceCatalogParams,
  OrvletAgentSkillReferenceCatalogParams,
  OrvletAgentRemovePluginMarketplaceParams,
  OrvletAgentRestoreBuiltinPluginParams,
  OrvletAgentRestoreDefaultPluginMarketplacesParams,
  OrvletAgentSetPluginEnabledParams,
  OrvletAgentSetAutomationEnabledParams,
  OrvletAgentUninstallPluginParams,
  OrvletAgentUpdatePluginMarketplaceParams,
  OrvletAgentUpdatePluginParams,
  OrvletAgentUpdateAutomationParams,
  OrvletAgentValidatePluginParams,
  OrvletAgentWorkspaceTarget,
} from "./orvletAgentPluginParams.js";
import type {
  OrvletAgentCheckSavedWorkflowScriptParams,
  OrvletAgentGetSavedWorkflowVersionParams,
  OrvletAgentListSavedWorkflowVersionsParams,
  OrvletAgentRestoreSavedWorkflowVersionParams,
  OrvletAgentSaveSavedWorkflowScriptParams,
  OrvletAgentDeleteSavedWorkflowParams,
  OrvletAgentGetSavedWorkflowParams,
  OrvletAgentListSavedWorkflowRunsParams,
  OrvletAgentListSavedWorkflowsParams,
  OrvletAgentMoveSavedWorkflowParams,
  OrvletAgentUpdateSavedWorkflowMetaParams,
} from "./orvletAgentWorkflowParams.js";

export interface OrvletAgentSessionTarget extends OrvletAgentWorkspaceTarget {
  sessionId: string;
}

export interface OrvletAgentResumeSessionParams extends OrvletAgentSessionTarget {
  model?: ModelSelection;
  thoughtLevel?: string;
  mcpServers?: OrvletAgentMcpServer[];
  /**
   * Approved MCP servers inherited from other agent tools (specs/config-inheritance.md), set by the
   * owning Host; the runtime adds them after its own servers and an Orvlet name always wins.
   */
  inheritedMcpServers?: OrvletAgentMcpServer[];
  // Cold recovery rebuilds the runtime; tool-level isolation must match creation so a resumed session
  // never exposes broader tool/execution powers than it was created with.
  toolAllowlist?: string[];
  toolDenylist?: string[];
  /**
   * A recipe run's tool limit and added servers (specs/recipes.md). The runtime keeps them with the
   * session and applies them on every resume; never dropped for compatibility (the create fails).
   */
  recipeLimits?: import("@orvlet/shared").OrvletRecipeLimits;
}

export interface OrvletAgentInitializeResult {
  available: boolean;
  workspaceKey: string;
  protocolName?: string;
  protocolVersion?: number;
  transportKind?: "stdio" | "websocket";
  reason?: string;
  reasonCode?: "provider_not_ready";
}

export interface OrvletAgentRunAutomationNowResult {
  status: "queued" | "duplicate";
}

export interface OrvletAgentWorkspaceRuntimeIdentity {
  generation: number;
  identity: string;
  processId?: number;
  workspaceKey: string;
}

export const ORVLET_AGENT_RUNTIME_UNAVAILABLE_CODE = "ORVLET_AGENT_RUNTIME_UNAVAILABLE";

/**
 * The agent runtime for a workspace failed at startup too often and is no longer restarted until the
 * user asks to try again (specs/process-lifecycle.md, "Restart backoff and crash-loop stop").
 */
export const ORVLET_AGENT_RUNTIME_START_BLOCKED_CODE = "ORVLET_AGENT_RUNTIME_START_BLOCKED";

export interface OrvletAgentRuntimeStartBlock {
  workspaceKey: string;
  /** Fast failures that stopped the restarts. */
  failureCount: number;
  blockedAt: number;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  /** The last line the runtime wrote to stderr (credentials redacted), when there was one. */
  detail?: string;
}

export type OrvletAgentRuntimePolicy = "start-if-needed" | "existing-only";

export interface OrvletAgentRuntimeLifecycleEvent extends OrvletAgentWorkspaceTarget {
  workspaceKey: string;
  runtimeIdentity: OrvletAgentWorkspaceRuntimeIdentity;
  state: "available" | "unavailable";
}

export interface OrvletAgentCreateSessionParams extends OrvletAgentWorkspaceTarget {
  scheduledTask?: import("@orvlet/shared/scheduled-delivery").ScheduledTaskReservation;
  creationOperation?: import("@orvlet/shared").OrvletTaskCreationOperation;
  sessionId?: string;
  sessionTraceId?: TraceId;
  parentSessionId?: string;
  mode?: OrvletSessionMode;
  model?: ModelSelection;
  /**
   * External ACP agent that carries out the task (specs/external-agents.md, rows 3222/3229): the
   * runtime must advertise `externalAgents`; a runtime that does not refuses the create instead of
   * silently running the built-in model.
   */
  externalAgent?: { agentId: string; useWorktree: boolean; nativeSessionId?: string; executionRole?: "text-only" | "read-only" };
  persistence?: OrvletSessionPersistence;
  thoughtLevel?: string;
  /** The automation execution session closes the model's second name; keep the first user query's title stable. */
  titleGenerationEnabled?: boolean;
  mcpServers?: OrvletAgentMcpServer[];
  /**
   * Approved MCP servers inherited from other agent tools (specs/config-inheritance.md), set by the
   * owning Host; the runtime adds them after its own servers and an Orvlet name always wins.
   */
  inheritedMcpServers?: OrvletAgentMcpServer[];
  toolAllowlist?: string[];
  toolDenylist?: string[];
  importedHistory?: OrvletSessionImportHistory;
  /** Explicit new-task permission selection, enforced by session creation. */
  permissionProfile?: import("@orvlet/shared/permission-profiles").PermissionProfileRequest;
  /** Main-agent profile id (specs/agent-profiles.md); refused by agents that do not advertise profiles. */
  agentProfile?: string;
}

export interface OrvletAgentListSessionsParams extends OrvletAgentWorkspaceTarget {
  /** Refresh only missing destination index summaries after a durable task move. */
  refreshIndex?: boolean;
  creationOperation?: import("@orvlet/shared").OrvletTaskCreationOperation;
  /** Exact immutable creation receipt, queried in the runtime store. */
  traceId?: string;
  sessionIds?: string[];
  runtimePolicy?: OrvletAgentRuntimePolicy;
  includeArchived?: boolean;
  limit?: number;
}

export interface OrvletAgentListSessionSubagentsParams extends OrvletAgentSessionTarget {
  endedCursor?: string;
  endedLimit?: number;
  /** The remote workspace host connection identity; only for choosing an existing Host, not for entering the CLI wire query. */
  remoteSessionId?: string;
}

export interface OrvletAgentAppUsageParams {
  range: AppUsageRange;
  timeZone?: string;
}

export interface OrvletAgentTaskTokenUsageParams extends OrvletAgentSessionTarget {
  /** `/session`: also count messages and report the storage path. */
  sessionDetails?: boolean;
}

export interface OrvletAgentReadSessionParams extends OrvletAgentSessionTarget {
  deliveryKind?: OrvletDeliveryKind;
  messageLimit?: number;
  afterSeq?: number;
  /** The passive index/observer can only read the existing runtime; fast reads of the session are forbidden. */
  runtimePolicy?: OrvletAgentRuntimePolicy;
}

export interface OrvletAgentReadSessionMessagesParams extends OrvletAgentSessionTarget {
  afterMessageId?: string;
  limit?: number;
}

export interface OrvletAgentReadSessionEventsParams extends OrvletAgentSessionTarget {
  afterSeq?: number;
  limit?: number;
}

export type OrvletAgentReadWorkspacePresentationParams = OrvletAgentWorkspaceTarget;

export interface OrvletAgentGrantWorkspaceHookTrustParams extends OrvletAgentWorkspaceTarget {
  bundleDigest: string;
  hookDeclarationDigest: string;
}

export interface OrvletAgentSendPromptParamsBase extends OrvletAgentSessionTarget {
  modelSelection?: ModelSelection;
  modelExecution?: import("@orvlet/shared/orvlet-protocol-v4").CommandPayloadMap["sendText"]["modelExecution"];
  inputId?: string;
  queryId?: string;
  messageId?: string;
  sessionTraceId?: TraceId;
  content: string;
  attachments?: Record<string, unknown>[];
  /** Provider-only current IAB state; UI/session persistence still uses the original contents. */
  browserAmbientContext?: OrvletBrowserAmbientContext;
  clientMode?: OrvletTaskClientMode;
  expectedRevision?: number;
  expectedProviderRevision?: string;
  runtimeProviderHeaders?: Record<string, string>;
  toolDenylist?: string[];
}

export type OrvletAgentSendPromptParams = OrvletAgentSendPromptParamsBase &
  OrvletBackgroundTurnAttribution;

export interface OrvletAgentCompactParams extends OrvletAgentSessionTarget {
  inputId?: string;
  instructions?: string;
  expectedRevision?: number;
}

export interface OrvletAgentGoalParams extends OrvletAgentSessionTarget {
  inputId?: string;
  action: OrvletSessionGoalAction;
  objective?: string;
  expectedRevision?: number;
}

export interface OrvletAgentSetModelParams extends OrvletAgentSessionTarget {
  model: ModelSelection;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface OrvletAgentSetThoughtLevelParams extends OrvletAgentSessionTarget {
  thoughtLevel?: string;
  expectedRevision?: number;
  persistAsWorkspaceLastUsed?: boolean;
}

export interface OrvletAgentSetModeParams extends OrvletAgentSessionTarget {
  mode: OrvletSessionMode;
  expectedRevision?: number;
}

export interface OrvletAgentSetOutputStyleParams extends OrvletAgentSessionTarget {
  outputStyle: { id: string; name: string; prompt: string; reminder?: string } | null;
}

export interface OrvletAgentGenerateWorkspaceTextParams extends OrvletAgentWorkspaceTarget {
  selection: OrvletWorkspaceGenerateTextParams["selection"];
  prompt?: string;
  messages?: OrvletWorkspaceGenerateTextParams["messages"];
  tools?: OrvletWorkspaceGenerateTextParams["tools"];
  querySource: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /**
   * Protocol RPC timeout. Long reasoning model requests will exceed the protocol client's default
   * 3 minutes; the caller must supply its own deadline to reach here, otherwise a timeout fires first,
   * which will also make onRequestTimeout mistakenly kill the stale process.
   */
  requestTimeoutMs?: number;
  /** Chosen by the caller to stream (`streamDeltas`) or cancel this request (specs/inline-prompt-editing.md). */
  operationId?: string;
  /** Fire `onDynamicWorkspaceTextDelta` while the text is written; needs `operationId`. */
  streamDeltas?: boolean;
}

export interface OrvletAgentChangeReviewParams extends OrvletAgentWorkspaceTarget {
  operationId: string;
  sessionId?: string;
  sourceLabel: string;
  files: ChangeReviewFile[];
  /** 2–3 parallel reviewers (specs/multi-agent-commands.md); absent means one reviewer. */
  reviewers?: ChangeReviewReviewer[];
  /** `simplify` proposes cleanup edits instead of findings (specs/simplify-changes.md). */
  mode?: "review" | "simplify" | "plan-step";
  /** The one reviewer's model (the `/review` model setting); ignored with `reviewers`. */
  modelSelection?: { providerId: string; modelId: string };
}

/** One room participant turn (specs/model-rooms.md); in-process callers only (carries a signal). */
export interface OrvletAgentRoomTurnParams extends OrvletAgentWorkspaceTarget {
  operationId: string;
  turn: Omit<RoomTurnParams, "workspace" | "operationId">;
  signal?: AbortSignal;
}

export interface OrvletAgentTestModelConnectivityParams extends OrvletAgentWorkspaceTarget {
  selection: OrvletProviderTestModelConnectivityParams["selection"];
  signal?: AbortSignal;
}

export interface OrvletAgentSessionRuntimePreferencesRequest extends OrvletSessionRequestRuntimePreferencesParams {
  requestId: string;
}

export interface OrvletAgentRespondSessionRuntimePreferencesParams {
  requestId: string;
  resolution:
    | { status: "resolved"; preferences: OrvletSessionRuntimePreferencesResult }
    | { status: "failed"; message: string };
}

export interface OrvletAgentSessionSubscribeParams extends OrvletAgentSessionTarget {
  deliveryKind: OrvletDeliveryKind;
  afterSeq?: number;
  includeSnapshot?: boolean;
  eventCoalescing?: {
    mode: "background-summary";
    intervalMs?: number;
  };
}

// ── v4 conversation channel (current) ──
// host send only: subscribe/unsubscribe/command are forwarded to the CLI v4 gateway,
// v4/conversation/frame notifications are fanned out to renderers by workspace.

export interface OrvletAgentConversationSubscribeParams extends OrvletAgentSessionTarget {
  /** The watermark is immutable: it is only allowed when the client actually holds the same state at that moment. */
  base?: { logEpoch: string; seq: number };
  visibility?: "foreground" | "background";
}

export interface OrvletAgentConversationUnsubscribeParams extends OrvletAgentWorkspaceTarget {
  subscriptionId: string;
  runtimePolicy?: OrvletAgentRuntimePolicy;
}

export interface OrvletAgentConversationResyncParams extends OrvletAgentWorkspaceTarget {
  subscriptionId: string;
  base: { logEpoch: string; seq: number } | null;
  forceSnapshot?: boolean;
  runtimePolicy?: OrvletAgentRuntimePolicy;
}

/** Paged query (rows/range): take a history window from the top. */
export interface OrvletAgentConversationRowsRangeParams extends OrvletAgentSessionTarget {
  /** Passive completion reconciliation must not start a runtime. */
  runtimePolicy?: OrvletAgentRuntimePolicy;
  sharePage?: { cursor?: import("@orvlet/shared/taskShare").TaskShareCursor };
  /** Fetch rows where rowId < beforeRowId; when beforeRowId is absent, go back from the current position to the front. */
  beforeRowId?: number;
  /** 1..rowsRangeMaxLimit (200). */
  limit: number;
}

/** The current effective branch ExitPlanMode The catalogue. */
export type OrvletAgentConversationPlansParams = OrvletAgentSessionTarget;

/** workflow run The event log subpage (the detailed page audit page); cursor = journal sequence. */
export interface OrvletAgentConversationWorkflowRunEventsParams extends OrvletAgentSessionTarget {
  runId: string;
  afterSequence?: number;
  limit?: number;
}

/** dwf run The search (reactivated after the search). */
export interface OrvletAgentConversationWorkflowRunsParams extends OrvletAgentSessionTarget {
  limit?: number;
}

// ── dwf User Product──
// ⚠ The term: artifact = The script `artifact.*` Published to**user**See the product (documents) / markdown / The pre-set sign)
// not run The upper layer returns the value (the same name for the latter inside the engine).

/** List of products; UI Cold Recovery and Central Details durable to read. */
export interface OrvletAgentConversationWorkflowRunArtifactsParams extends OrvletAgentSessionTarget {
  runId: string;
}

/** Pre-set numbering of the signs; cursor = journal sequence (Strictly greater than that). */
export interface OrvletAgentConversationWorkflowRunArtifactDataParams extends OrvletAgentSessionTarget {
  runId: string;
  artifactId: string;
  afterSequence?: number;
  limit?: number;
}

/** The content of the product byte, once a piece (≤ 512 KiB, Shape by letter attachmentRead). */
export interface OrvletAgentConversationWorkflowRunArtifactReadParams extends OrvletAgentSessionTarget {
  runId: string;
  artifactId: string;
  version: number;
  offset: number;
  limit: number;
}

// ── dwf workspace transcript──
/** The list: One run of files.* / git.* / world.run Not with the original text. */
export interface OrvletAgentConversationWorkflowRunWorkspaceParams extends OrvletAgentSessionTarget {
  runId: string;
}

/** Body of a workspace node, press maxBytes The limit is limited (the limit and the limit are limited) CLI on the side of the network). */
export interface OrvletAgentConversationWorkflowRunNodeResultParams extends OrvletAgentSessionTarget {
  runId: string;
  siteId: string;
  ordinal: number;
  maxBytes?: number;
}

export interface OrvletAgentBackgroundBashOutputParams extends OrvletAgentSessionTarget {
  workId: string;
}

export interface OrvletAgentConversationFileChangesParams extends OrvletAgentSessionTarget {
  target: ConversationRowTarget;
  baseRevision: number;
  baseLogEpoch: string;
}

export interface OrvletAgentConversationFileRewindPreviewParams extends OrvletAgentSessionTarget {
  target: ConversationRowTarget;
  baseRevision: number;
  baseLogEpoch: string;
}

export type OrvletAgentConversationCheckpointsParams = OrvletAgentSessionTarget;

export interface OrvletAgentConversationCheckpointRestorePreviewParams
  extends OrvletAgentSessionTarget {
  checkpointId: string;
}

export interface OrvletAgentConversationCommandParams extends OrvletAgentWorkspaceTarget {
  envelope: CommandEnvelope;
  /** only host Internal use Browser Use runtime Not to enter the border v4 wire envelope. */
  clientMode?: OrvletTaskClientMode;
  /** Command ids whose acknowledgement the client has received; the Host frees their stored results. */
  ackedCommandIds?: readonly string[];
  /** Ids the client still considers unresolved; the Host frees every other stored result of this client. */
  unresolvedCommandIds?: readonly string[];
}

export interface OrvletAgentCommandsQueryParams extends OrvletAgentWorkspaceTarget {
  commands: CommandKey[];
}

/** UI Not carrying connectionId; connection scope using trusted carrier Injection wire identity. */
export interface OrvletAgentAttachmentBeginParams extends OrvletAgentSessionTarget {
  uploadId: string;
  fileName: string;
  mime: string;
  totalBytes: number;
  totalChunks: number;
  checksum: string;
}

export interface OrvletAgentAttachmentChunkParams extends OrvletAgentSessionTarget {
  uploadId: string;
  chunkIndex: number;
  dataBase64: string;
}

export interface OrvletAgentAttachmentTerminalParams extends OrvletAgentSessionTarget {
  uploadId: string;
}

export interface OrvletAgentAttachmentReadParams extends OrvletAgentSessionTarget {
  ref: string;
  target?: ConversationRowTarget;
  attachmentIndex?: number;
  offset: number;
  limit: number;
}

export interface OrvletAgentConversationAttachmentReadParams extends OrvletAgentSessionTarget {
  readOnlyShare?: boolean;
  binding?: string;
  ref: string;
  target: ConversationRowTarget;
  attachmentIndex: number;
  offset: number;
  limit: number;
}

export interface OrvletAgentConversationAttachmentStatParams extends OrvletAgentSessionTarget {
  ref: string;
  target: ConversationRowTarget;
  attachmentIndex: number;
}

export interface OrvletAgentAttachmentPreviewSourceParams extends OrvletAgentSessionTarget {
  ref: string;
  target?: ConversationRowTarget;
  attachmentIndex?: number;
}

/** host scope within transport the control area; connectionId Only through trusted carrier to inject. */
export interface OrvletAgentConnectionFlowParams extends OrvletAgentWorkspaceTarget {
  state: V4ConnectionFlowState;
}

/** sessions-index: workspace List of Classes (No) sessionId The dimension). */
export interface OrvletAgentSessionsIndexSubscribeParams extends OrvletAgentWorkspaceTarget {
  base?: { logEpoch: string; seq: number };
  visibility?: "foreground" | "background";
  /**
   * subscriber-scoped suffix: CLI Focus on replacement (connectionId, topic) and judge,
   * host A number of independent consumers in the process renderer side bar / task-index syncer)Subscribe to the same topic when
   * Must be different connectionId, Otherwise, one another replaces the subscription generation host Connected id.
   */
  subscriberScope?: string;
  /**
   * task-list Passive observers must use existing-only; runtime Return to stability when there is no unavailable,
   * Do not start it merely to establish a list subscription Agent. Defaults to maintain a visible session entry of the old behavior.
   */
  runtimePolicy?: OrvletAgentRuntimePolicy;
}

/** workspace-config: workspace List of lists ( config options + slash The catalogue). */
export interface OrvletAgentWorkspaceConfigSubscribeParams extends OrvletAgentWorkspaceTarget {
  base?: { logEpoch: string; seq: number };
  visibility?: "foreground" | "background";
  subscriberScope?: string;
  runtimePolicy?: OrvletAgentRuntimePolicy;
}

export type OrvletAgentServiceEvent =
  | { type: "session.event"; event: OrvletSessionEvent }
  | { type: "state.updated"; notification: OrvletStateUpdatedNotification }
  | { type: "permission.request"; request: OrvletPermissionRequestParams }
  | { type: "userInput.request"; request: OrvletUserInputRequestParams }
  | {
      type: "userInput.response";
      requestId: string;
      response: OrvletUserInputResponse;
    }
  | { type: "snapshot"; snapshot: OrvletSessionStateSnapshot };

export interface OrvletAgentAppRuntimePreferences {
  askUserQuestionAutoResolutionEnabled: boolean;
  modelIoFullRetentionEnabled?: boolean;
  autoCompactThresholdPercent?: number;
  autoCompactStrategy?: import("@orvlet/shared").AutoCompactStrategy;
  /** `null` turns the attached-file budget off. */
  attachmentTokenBudget?: number | null;
  /** Characters of history handed to a newly selected AI; null restores the default. */
  contextHandoffMaxChars?: number | null;
  /** Idle compaction before the prompt cache expires (specs/prompt-cache-idle.md). */
  idleCacheCompaction?: import("@orvlet/shared/prompt-cache-idle").IdleCacheCompactionPreference;
}

export interface OrvletAgentLocalRuntimeChildProcesses {
  pid: number;
  provider: string;
  workspacePath: string;
  lane?: string;
  children: OrvletProcessChildProcess[];
}

export interface OrvletAgentStorageStartupSnapshot {
  generation: number;
  state: OrvletStorageStartupState | null;
}

export interface IOrvletAgentService {
  /** Move a persisted task under runtime driver exclusion, preserving its id and transcript. */
  moveSessionWorkspace(params: OrvletAgentWorkspaceTarget & { move: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams }): Promise<import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams["destination"] & { taskId: string }>;

  /** The control page does not require a account or model and does not send any ordinary protocol requests. */
  prepareStorage(params: OrvletAgentWorkspaceTarget): Promise<void>;
  getStorageStartupState(
    params: OrvletAgentWorkspaceTarget,
  ): Promise<OrvletAgentStorageStartupSnapshot | null>;
  onDynamicStorageStartupState(
    params: OrvletAgentWorkspaceTarget,
  ): Event<OrvletAgentStorageStartupSnapshot>;
  initialize(params: OrvletAgentWorkspaceTarget): Promise<OrvletAgentInitializeResult>;
  /**
   * synchronous App Prefer to all active activities workspace; This is not free to start Agent.
   */
  syncAppRuntimePreferences(preferences: OrvletAgentAppRuntimePreferences): Promise<void>;
  getWorkspaceRuntimeIdentity(
    params: OrvletAgentWorkspaceTarget,
  ): Promise<OrvletAgentWorkspaceRuntimeIdentity>;
  createSession(params: OrvletAgentCreateSessionParams): Promise<OrvletSessionStateSnapshot>;
  resumeSession(params: OrvletAgentResumeSessionParams): Promise<OrvletSessionStateSnapshot>;
  listSessions(params: OrvletAgentListSessionsParams): Promise<OrvletSessionInfo[]>;
  listSessionSubagents(
    params: OrvletAgentListSessionSubagentsParams,
  ): Promise<OrvletSessionSubagentsResult>;
  getAppUsageStats(params: OrvletAgentAppUsageParams): Promise<AppUsageSnapshot>;
  getTaskTokenUsage(params: OrvletAgentTaskTokenUsageParams): Promise<OrvletTaskTokenUsageResult>;
  readSession(params: OrvletAgentReadSessionParams): Promise<OrvletSessionStateSnapshot>;
  readSessionMessages(
    params: OrvletAgentReadSessionMessagesParams,
  ): Promise<OrvletMessageWithParts[]>;
  readSessionDebug(params: OrvletAgentSessionTarget): Promise<SessionDebugSnapshot>;
  /**
   * The redacted, in-memory last model request of a session (specs/request-inspector.md). Asks only
   * an agent that is already running. Optional so hosts without it show "not available".
   */
  /** What resuming an idle task would cost (specs/prompt-cache-idle.md); asks only a running agent. */
  estimateResume?(
    params: OrvletAgentSessionTarget & { inputPerMillionUsd?: number },
  ): Promise<import("@orvlet/shared/prompt-cache-idle").SessionEstimateResumeResult>;
  readLastModelRequest?(
    params: OrvletAgentSessionTarget & {
      /** One kept request by the runner's request id (specs/status-bar.md); null when gone. */
      requestId?: string;
    },
  ): Promise<import("@orvlet/shared/last-model-request").LastModelRequestResult>;
  /**
   * The rate-limit headers of each provider's latest response in the running agent of the session's
   * workspace (specs/rate-limits-and-reset.md). Asks only an agent that is already running.
   */
  readProviderRateLimits?(
    params: OrvletAgentSessionTarget,
  ): Promise<import("@orvlet/shared/provider-rate-limits").ProviderRateLimitsResult>;
  /**
   * Explicitly warms the session's own Orvlet Engine cache partition with its last agent-step
   * prompt (specs/provider-cache-controls.md, "Explicit warming"). Asks only an agent that is
   * already running; generates nothing, runs no tools and reports a refusal or failure as such.
   */
  warmPromptCache?(
    params: OrvletAgentSessionTarget,
  ): Promise<import("@orvlet/shared/provider-cache-controls").PromptCacheWarmResult>;
  /**
   * Row 2142: prefills the composer's typed draft on the task's exact rendered agent prefix, from
   * the running agent's memory only. Generates nothing; a task with no last request answers
   * `no_request`.
   */
  draftReadAhead?(
    params: OrvletAgentSessionTarget & {
      model: string;
      draft: string;
    },
  ): Promise<import("@orvlet/shared/provider-cache-controls").DraftReadAheadResult>;
  /**
   * The original value of a privacy-filter placeholder of the session's task, from the running
   * agent's memory (specs/privacy-filter.md). Asks only an agent that is already running.
   */
  revealPrivacyFilterPlaceholder?(
    params: OrvletAgentSessionTarget & { placeholder: string },
  ): Promise<import("@orvlet/shared/privacy-filter").PrivacyFilterRevealResult>;
  /**
   * Checks the file:line references and code quotes of one assistant answer against the files of
   * the task's workspace, in that workspace's agent (specs/citation-check.md). Read-only.
   */
  checkCitations?(
    params: OrvletAgentSessionTarget & { messageId?: string; answerText?: string; expectedRevision?: string },
  ): Promise<import("@orvlet/shared/citation-check").CitationCheckResult>;
  readSessionEvents(params: OrvletAgentReadSessionEventsParams): Promise<OrvletSessionEvent[]>;
  /**
   * Writes the session's protocol events, secrets removed, to a JSON file in the app's export folder and returns its
   * path, for the raw log line of Copy as Markdown (specs/conversation-export.md, row 2440). Absent where the host
   * cannot write there.
   */
  exportSessionTranscript?(params: OrvletAgentSessionTarget): Promise<{ path: string; events: number }>;
  readWorkspacePresentation(
    params: OrvletAgentReadWorkspacePresentationParams,
  ): Promise<OrvletWorkspacePresentation>;
  /** none task/session of Settings Pre-confidence of the Agent It will be re-detected and tested canonical snapshot. */
  grantWorkspaceHookTrust(
    params: OrvletAgentGrantWorkspaceHookTrustParams,
  ): Promise<OrvletWorkspaceHookTrustGrantResult>;
  listMcpServerStatuses(params: OrvletAgentListMcpServerStatusesParams): Promise<OrvletMcpListResult>;
  /** MCP tool inspector (specs/mcp-server-mode.md): what an already connected server offers. */
  inspectMcpServer?(
    params: OrvletAgentWorkspaceTarget & { serverName: string },
  ): Promise<import("@orvlet/shared").OrvletMcpInspectResult>;
  /**
   * Settings → Memory review (specs/memory-review-corrections.md): the management agent runs the
   * CLI memory store on one project's memory folder, named by its folder id.
   */
  reviewProjectMemory?(params: { folderId: string }): Promise<import("@orvlet/shared").OrvletMemoryReviewResult>;
  reviseProjectMemory?(
    params: import("@orvlet/shared").OrvletMemoryReviseParams,
  ): Promise<import("@orvlet/shared").OrvletMemoryReviseResult>;
  /** Deleted tasks of a workspace are deleted memory sources (specs/memory-review-corrections.md). */
  markMemorySourcesDeleted?(
    params: import("@orvlet/shared").OrvletMemorySourcesDeletedParams,
  ): Promise<import("@orvlet/shared").OrvletMemorySourcesDeletedResult>;
  /**
   * Deletes deleted tasks' history in the agent process that owns their local workspace
   * (specs/task-history-deletion.md).
   */
  deleteTaskHistory?(
    params: { workspacePath: string; workspaceIdentity?: string; taskIds: string[] },
  ): Promise<import("@orvlet/shared").OrvletTaskHistoryDeleteResult>;
  /** Sign out of an HTTP/SSE MCP server (specs/mcp-oauth-storage.md). */
  signOutMcpServer?(
    params: OrvletAgentWorkspaceTarget & Omit<import("@orvlet/shared").OrvletMcpSignOutParams, "workspace">,
  ): Promise<import("@orvlet/shared").OrvletMcpSignOutResult>;
  /** Re-approval of a held changed MCP tool definition (specs/mcp-tool-definition-changes.md). */
  approveMcpToolDefinition?(
    params: OrvletAgentWorkspaceTarget & Omit<import("@orvlet/shared").OrvletMcpApproveToolDefinitionParams, "workspace">,
  ): Promise<import("@orvlet/shared").OrvletMcpApproveToolDefinitionResult>;
  /** MCP tool inspector: one hand-run tool call under the project's rules. */
  callMcpToolFromInspector?(
    params: OrvletAgentWorkspaceTarget & {
      serverName: string;
      toolName: string;
      arguments: Record<string, unknown>;
      confirmed: boolean;
    },
  ): Promise<import("@orvlet/shared").OrvletMcpInspectCallToolResult>;
  /** Apps page (specs/mcp-apps.md): MCP Apps of the connected servers, outside a chat. */
  listMcpApps?(params: OrvletAgentWorkspaceTarget): Promise<import("@orvlet/shared").OrvletMcpListAppsResult>;
  readMcpAppPageResource?(
    params: OrvletAgentWorkspaceTarget & { serverName: string; uri: string },
  ): Promise<import("@orvlet/shared").OrvletMcpAppReadResourceResult>;
  callMcpAppPageTool?(
    params: OrvletAgentWorkspaceTarget & {
      serverName: string;
      toolName: string;
      arguments: Record<string, unknown>;
      confirmed: boolean;
    },
  ): Promise<import("@orvlet/shared").OrvletMcpInspectCallToolResult>;
  listPlugins(params: OrvletAgentPluginViewParams): Promise<OrvletPluginsListResult>;
  /**
   * Plugin Reference to Dialogue catalog: session-scoped Read-only projection.
   * go to workspace grade agent client (session Records exist only in the process) and do not go to the independent plugin management process.
   */
  getPluginReferenceCatalog(
    params: OrvletAgentPluginReferenceCatalogParams,
  ): Promise<OrvletPluginsReferenceCatalogResult>;
  /** Composer Skill citation catalog; with sessionId Time to read it runtime The Cold Photo. */
  getSkillReferenceCatalog(
    params: OrvletAgentSkillReferenceCatalogParams,
  ): Promise<OrvletSkillsReferenceCatalogResult>;
  // The workflow has been preserved GUI The center: workspace Level, no session, call the current sweep `<cwd>/.orvlet/workflows/`.
  // The entire archive `scope: "global"`: with workspace Use it as a carrier, not as a car services The layer is selected when the carrier operates.
  listSavedWorkflows(params: OrvletAgentListSavedWorkflowsParams): Promise<OrvletWorkflowsListResult>;
  getSavedWorkflow(params: OrvletAgentGetSavedWorkflowParams): Promise<OrvletWorkflowsGetResult>;
  updateSavedWorkflowMeta(
    params: OrvletAgentUpdateSavedWorkflowMetaParams,
  ): Promise<OrvletWorkflowsUpdateMetaResult>;
  deleteSavedWorkflow(
    params: OrvletAgentDeleteSavedWorkflowParams,
  ): Promise<OrvletWorkflowsDeleteResult>;
  listSavedWorkflowRuns(
    params: OrvletAgentListSavedWorkflowRunsParams,
  ): Promise<OrvletWorkflowsRunsResult>;
  // in the project archive / Moving the same name file between the general archives:
  // `workspace` is the carrier (transmitted to the project transfer target project, transferred to the global source project),`to` It is a point archive; it does not cover the existing objectives.
  moveSavedWorkflow(params: OrvletAgentMoveSavedWorkflowParams): Promise<OrvletWorkflowsMoveResult>;
  // Visual workflow editor (specs/visual-workflow-editor.md): check a script with the CreateWorkflow
  // analyzer, save the whole file against the SHA-256 it was opened at, and list, read or restore the
  // versions kept on each save. None of these starts a run.
  checkSavedWorkflowScript(
    params: OrvletAgentCheckSavedWorkflowScriptParams,
  ): Promise<OrvletWorkflowsCheckResult>;
  saveSavedWorkflowScript(
    params: OrvletAgentSaveSavedWorkflowScriptParams,
  ): Promise<OrvletWorkflowsSaveResult>;
  listSavedWorkflowVersions(
    params: OrvletAgentListSavedWorkflowVersionsParams,
  ): Promise<OrvletWorkflowsVersionsResult>;
  getSavedWorkflowVersion(
    params: OrvletAgentGetSavedWorkflowVersionParams,
  ): Promise<OrvletWorkflowsGetVersionResult>;
  restoreSavedWorkflowVersion(
    params: OrvletAgentRestoreSavedWorkflowVersionParams,
  ): Promise<OrvletWorkflowsRestoreVersionResult>;
  // The audit log of the machine that runs the workspace (specs/audit-log.md): a remote workspace
  // answers with the remote host's log.
  listAuditLog(
    params: OrvletAgentWorkspaceTarget & Omit<AuditListParams, "workspace">,
  ): Promise<AuditListResult>;
  verifyAuditLog(params: OrvletAgentWorkspaceTarget): Promise<AuditVerifyResultWire>;
  signTaskBundleReceipt(params: OrvletAgentSessionTarget & { transcriptDiffHash: string }): Promise<TaskBundleReceipt>;
  // Dry run of a command before approving it, on the host that runs the workspace
  // (specs/command-dry-run.md).
  dryRunCommand(
    params: OrvletAgentWorkspaceTarget & { command: string; cwd?: string },
  ): Promise<CommandDryRunResult>;
  // Project permission rules in Settings, read and written on the host that runs the workspace
  // (specs/tool-approvals.md, "Rule reasons and the rule tester").
  getProjectPermissionRules(params: OrvletAgentWorkspaceTarget): Promise<OrvletPermissionRulesGetResult>;
  /** Suggested rules and reviewer notes from local history (specs/tool-approvals.md); optional for older hosts. */
  proposeProjectPermissionRules?(
    params: OrvletAgentWorkspaceTarget,
  ): Promise<import("@orvlet/shared").OrvletPermissionRulesProposeResult>;
  updateProjectPermissionRules(
    params: OrvletAgentWorkspaceTarget & {
      rules: OrvletProjectPermissionRules;
      expectedDigest: string;
      /** Replaces the project's artifact review policy (specs/review-feedback.md). */
      artifactReview?: ArtifactReviewPolicy;
    },
  ): Promise<OrvletPermissionRulesUpdateResult>;
  testProjectPermissionRules(
    params: OrvletAgentWorkspaceTarget & { command: string },
  ): Promise<OrvletPermissionRulesTestResult>;
  /** Live preview of an edited "Always allow" rule (specs/tool-approvals.md). */
  previewApprovalScope(
    params: OrvletAgentWorkspaceTarget & Omit<OrvletApprovalScopePreviewParams, "workspace">,
  ): Promise<OrvletApprovalScopePreviewResult>;
  /** `/codesearch` on the host that runs the workspace (specs/review-feedback.md). */
  codeSearch(
    params: OrvletAgentWorkspaceTarget & Omit<OrvletCodeSearchParams, "workspace">,
  ): Promise<OrvletCodeSearchResult>;
  // Settings → Extensions, on the host that runs the workspace (specs/extensions.md).
  listExtensions(params: OrvletAgentWorkspaceTarget): Promise<OrvletExtensionsListResult>;
  listExtensionWidgets(params: OrvletAgentWorkspaceTarget): Promise<OrvletExtensionsWidgetsResult>;
  /** Runs one extension's offline tests on that host (specs/extension-test-harness.md). */
  testExtension(params: OrvletAgentWorkspaceTarget & { id: string }): Promise<OrvletExtensionsTestResult>;
  updateExtension(
    params: OrvletAgentWorkspaceTarget & {
      id: string;
      enabled?: boolean;
      allowToolInterception?: boolean;
      /** Allow or disallow one model provider (specs/extensions-model-providers.md, "Consent"). */
      modelProviderGrant?: { id: string; allowed: boolean };
    },
  ): Promise<OrvletExtensionsUpdateResult>;
  getPluginsOverview(params: OrvletAgentPluginViewParams): Promise<OrvletPluginsOverviewResult>;
  /**
   * Resource Manager: The Book Host All in local Agent The process (including plugin / mcp-status The Swimming Course,
   * and to survive each runtime request `process/childProcesses`; The individual runtime Failure leaves it children for the empty.
   */
  collectLocalRuntimeChildProcesses(
    signal?: AbortSignal,
  ): Promise<OrvletAgentLocalRuntimeChildProcesses[]>;
  /**
   * The Mac woke from sleep (specs/interrupted-turns.md): tells every local chat agent process so it
   * can watch its running turns. An agent without the method is skipped. Returns how many were told.
   */
  notifyPowerResumed?(params: { resumedAtMs: number; suspendedAtMs?: number }): Promise<number>;
  addPluginMarketplace(
    params: OrvletAgentAddPluginMarketplaceParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  removePluginMarketplace(
    params: OrvletAgentRemovePluginMarketplaceParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  /** Registers the default marketplaces that are missing, without any request (specs/plugin-sources.md). */
  restoreDefaultPluginMarketplaces(
    params: OrvletAgentRestoreDefaultPluginMarketplacesParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  updatePluginMarketplace(
    params: OrvletAgentUpdatePluginMarketplaceParams,
  ): Promise<OrvletPluginsMarketplaceMutationResult>;
  installPlugin(params: OrvletAgentInstallPluginParams): Promise<OrvletPluginsInstallResult>;
  cancelPluginOperation(
    params: OrvletAgentCancelPluginOperationParams,
  ): Promise<OrvletPluginsCancelOperationResult>;
  uninstallPlugin(params: OrvletAgentUninstallPluginParams): Promise<OrvletPluginsUninstallResult>;
  updatePlugin(params: OrvletAgentUpdatePluginParams): Promise<OrvletPluginsInstallResult>;
  restoreBuiltinPlugin(
    params: OrvletAgentRestoreBuiltinPluginParams,
  ): Promise<OrvletPluginsRestoreBuiltinResult>;
  configurePlugin(params: OrvletAgentConfigurePluginParams): Promise<OrvletPluginsConfigureResult>;
  resetPluginConfig(
    params: OrvletAgentResetPluginConfigParams,
  ): Promise<OrvletPluginsConfigureResult>;
  validatePlugin(params: OrvletAgentValidatePluginParams): Promise<OrvletPluginsValidateResult>;
  describePlugin(params: OrvletAgentDescribePluginParams): Promise<OrvletPluginsDescribeResult>;
  setPluginEnabled(params: OrvletAgentSetPluginEnabledParams): Promise<OrvletPluginsSetEnabledResult>;
  // ---- timely task(automation)management ----
  listAutomations(params: OrvletAgentWorkspaceTarget): Promise<OrvletAutomation[]>;
  listAllAutomations(): Promise<OrvletAutomation[]>;
  createAutomation(params: OrvletAgentCreateAutomationParams): Promise<OrvletAutomation>;
  updateAutomation(params: OrvletAgentUpdateAutomationParams): Promise<OrvletAutomation | null>;
  deleteAutomation(params: OrvletAgentAutomationIdParams): Promise<void>;
  setAutomationEnabled(params: OrvletAgentSetAutomationEnabledParams): Promise<void>;
  restartAutomation(params: OrvletAgentAutomationIdParams): Promise<void>;
  runAutomationNow(params: OrvletAgentAutomationIdParams): Promise<OrvletAgentRunAutomationNowResult>;
  listAutomationRuns(params: OrvletAgentAutomationIdParams): Promise<OrvletAutomationRun[]>;
  deleteAutomationRun(params: OrvletAgentDeleteAutomationRunParams): Promise<void>;
  /** Mark Read for every finished run in the history (specs/scheduled-tasks.md, "Run history"); returns how many changed. */
  markAutomationRunsRead(params: OrvletAgentAutomationIdParams): Promise<number>;
  /** Archives every finished run in one action; runs still going are not eligible. Returns how many changed. */
  archiveAutomationRuns(params: OrvletAgentAutomationIdParams): Promise<number>;
  /** Brings archived runs back into the history. */
  unarchiveAutomationRuns(params: OrvletAgentAutomationIdParams): Promise<number>;
  /** Cancels a running runner run (specs/runner-scheduled-automations-row1361.md); false when there is none. */
  cancelAutomationRun?(params: OrvletAgentDeleteAutomationRunParams): Promise<boolean>;
  generateWorkspaceText(
    params: OrvletAgentGenerateWorkspaceTextParams,
  ): Promise<OrvletWorkspaceGenerateTextResult>;
  testModelConnectivity(
    params: OrvletAgentTestModelConnectivityParams,
  ): Promise<OrvletProviderTestModelConnectivityResult>;
  /** Review changes with the read-only reviewer in the workspace's agent (specs/change-review.md). */
  reviewChanges(params: OrvletAgentChangeReviewParams): Promise<ChangeReviewResult>;
  /** Asks the agent to stop a review; a review that already finished is unaffected. */
  cancelChangeReview(params: OrvletAgentWorkspaceTarget & { operationId: string }): Promise<void>;
  /** Progress of one review, by the operation id the caller chose. */
  onDynamicChangeReviewProgress(params: { operationId: string }): Event<ChangeReviewProgress>;
  /** One room participant turn in the workspace's agent (specs/model-rooms.md); aborting the signal cancels it. */
  runRoomTurn(params: OrvletAgentRoomTurnParams): Promise<RoomTurnResult>;
  /** Answers a tool approval of a room turn in flight. */
  answerRoomTurnApproval(params: OrvletAgentWorkspaceTarget & RoomTurnApprovalParams): Promise<void>;
  /** Progress of one room turn (streaming text, tools, approvals), by the caller's operation id. */
  onDynamicRoomTurnProgress(params: { operationId: string }): Event<RoomTurnProgress>;
  /** Streamed text of a generateWorkspaceText request with streamDeltas (specs/inline-prompt-editing.md). */
  onDynamicWorkspaceTextDelta(params: { operationId: string }): Event<string>;
  /** Cancels a generateWorkspaceText request by the operationId its caller chose. */
  cancelWorkspaceText(params: OrvletAgentWorkspaceTarget & { operationId: string }): Promise<void>;
  /**
   * @deprecated: send the main path is shrinking v4 sendText there are only two consumption points —
   * adapter With the attachment input return (to remove the attachment command after landing) and orvletSessionService
   * pass-through; The new code is prohibited.
   */
  sendPrompt(params: OrvletAgentSendPromptParams): Promise<OrvletSessionSendResult>;
  compactSession(params: OrvletAgentCompactParams): Promise<OrvletSessionCompactResult>;
  goalSession(params: OrvletAgentGoalParams): Promise<OrvletSessionGoalResult>;
  /** MCP resources of this live session's connected servers (specs/mcp-resources.md). */
  listMcpResources?(
    params: OrvletAgentSessionTarget & { serverName?: string },
  ): Promise<import("@orvlet/shared").OrvletMcpListResourcesResult>;
  /** MCP Apps (specs/mcp-apps.md): read a `ui://` resource on a server of this live session. */
  readMcpAppResource?(
    params: OrvletAgentSessionTarget & { serverName: string; uri: string; externalAppId?: string },
  ): Promise<import("@orvlet/shared").OrvletMcpAppReadResourceResult>;
  /** MCP Apps: an app's tool call; the CLI runs it through the normal approvals. */
  callMcpAppTool?(
    params: OrvletAgentSessionTarget & {
      externalAppId?: string;
      serverName: string;
      toolName: string;
      arguments: Record<string, unknown>;
    },
  ): Promise<import("@orvlet/shared").OrvletMcpAppCallToolResult>;
  /**
   * MCP Apps page-registered tools (specs/mcp-apps.md, row 1621): publish one mount's
   * descriptors into the live session's model-visible tool list; an empty list removes them.
   */
  setMcpAppPageTools?(
    params: OrvletAgentSessionTarget & {
      mountId: string;
      serverName: string;
      tools: import("@orvlet/shared").OrvletMcpAppPageToolDescriptor[];
    },
  ): Promise<import("@orvlet/shared").OrvletMcpAppSetPageToolsResult>;
  /** One approved model call of a page tool, routed to the owning window's bridge. */
  onDynamicMcpAppPageToolInvoke?(
    params: OrvletAgentSessionTarget,
  ): Event<import("@orvlet/shared").OrvletMcpAppInvokePageToolParams>;
  /** Answer a pending page-tool invoke with the bridge's bounded result. False: no such request. */
  respondMcpAppPageToolInvoke?(
    params: OrvletAgentSessionTarget & {
      requestId: string;
      result: import("@orvlet/shared").OrvletMcpAppPageToolResult;
    },
  ): Promise<boolean>;
  /**
   * Live artifacts (specs/live-artifacts.md): a page's tool call. The CLI always asks for approval
   * in the task unless `allowedByArtifactRule` (the user's per-artifact rule) is true.
   */
  callLiveArtifactTool?(
    params: OrvletAgentSessionTarget & {
      toolName: string;
      arguments: Record<string, unknown>;
      artifactTitle: string;
      allowedByArtifactRule: boolean;
    },
  ): Promise<import("@orvlet/shared").OrvletLiveArtifactToolResult>;
  closeSession(
    params: OrvletAgentSessionTarget & { expectedPersistence?: "deferred" | "immediate" },
  ): Promise<boolean>;
  setModel(params: OrvletAgentSetModelParams): Promise<OrvletSessionStateSnapshot>;
  setThoughtLevel(params: OrvletAgentSetThoughtLevelParams): Promise<OrvletSessionStateSnapshot>;
  setMode(params: OrvletAgentSetModeParams): Promise<OrvletSessionStateSnapshot>;
  /** Output style of an open task (specs/personalization.md); `applied: false` when not running. */
  setSessionOutputStyle(params: OrvletAgentSetOutputStyleParams): Promise<{ applied: boolean }>;
  /** Phone-local lock and grant of an open task (row 1706); `applied: false` when not running. */
  setSessionPhoneControl(
    params: OrvletAgentSessionTarget & { phoneControl: import("@orvlet/shared").PhoneControlRuntimePreference | null },
  ): Promise<{ applied: boolean }>;
  respondSessionRuntimePreferences(
    params: OrvletAgentRespondSessionRuntimePreferencesParams,
  ): Promise<void>;
  onDynamicSessionRuntimePreferencesRequest(): Event<OrvletAgentSessionRuntimePreferencesRequest>;
  /**
   * @deprecated The Old Contract ( session/subscribe + session/event + state.updated).
   * task-index syncer has moved v4 sessions-index/workspace-config and the
   * Only remaining orvletTaskServiceAdapter.onDynamicTaskEvent (replayable Read the way for consumption.
   * Writing the path is overwhelmed v4 Command page; this subscription is the source of the reading route projection.
   */
  onDynamicSessionEvent(params: OrvletAgentSessionSubscribeParams): Event<OrvletAgentServiceEvent>;
  // ── v4 conversation The Canyon (Current)──
  /** RPC attachment Read first after building host reliable hello. */
  helloConversationV4(): Promise<HelloMessage>;
  /** hello Return after the exam clientHello; metadata cannot be covered connection mode/profile. */
  initializeConversationV4(clientHello: ClientHello): Promise<void>;
  /** Only for trusted host relay/facade; terminal RPC caller must be connection scope to refuse. */
  setConnectionFlowStateV4(params: OrvletAgentConnectionFlowParams): Promise<void>;
  subscribeConversationV4(
    params: OrvletAgentConversationSubscribeParams,
  ): Promise<V4ConversationSubscribeResult>;
  resyncConversationV4(
    params: OrvletAgentConversationResyncParams,
  ): Promise<V4ConversationResyncResult>;
  unsubscribeConversationV4(params: OrvletAgentConversationUnsubscribeParams): Promise<void>;
  /** rows/range The page query (loadOlder The history is upward). */
  conversationRowsRangeV4(
    params: OrvletAgentConversationRowsRangeParams,
  ): Promise<V4ConversationRowsRangeResult>;
  conversationPlansV4(
    params: OrvletAgentConversationPlansParams,
  ): Promise<V4ConversationPlansResult>;
  /** workflow run The event log page; and plans Same family (read-only, in a state of emergency, overtime security). */
  conversationWorkflowRunEventsV4(
    params: OrvletAgentConversationWorkflowRunEventsParams,
  ): Promise<V4ConversationWorkflowRunEventsResult>;
  /** Existing active task's branch/foreground boundary; unavailable tasks are never resumed. */
  conversationRepairBoundaryV4(params: OrvletAgentSessionTarget): Promise<import("@orvlet/shared").RepairBoundaryResult>;
  /** Inert persisted repair observations; querying does not resume the task or its loop. */
  conversationRepairReceiptsV4(params: OrvletAgentSessionTarget & { limit?: number }): Promise<import("@orvlet/shared").RepairHistoryResult>;
  /** workflow run the point; journal-backed After reboot it was found. */
  conversationWorkflowRunsV4(
    params: OrvletAgentConversationWorkflowRunsParams,
  ): Promise<V4ConversationWorkflowRunsResult>;
  /** workflow run the user’s list of products; and plans Same family (read-only, in a state of emergency, overtime security). */
  conversationWorkflowRunArtifactsV4(
    params: OrvletAgentConversationWorkflowRunArtifactsParams,
  ): Promise<V4ConversationWorkflowRunArtifactsResult>;
  /** Pre-set page of the item; hook using itemCount The change is increased by the signal. */
  conversationWorkflowRunArtifactDataV4(
    params: OrvletAgentConversationWorkflowRunArtifactDataParams,
  ): Promise<V4ConversationWorkflowRunArtifactDataResult>;
  /** The content of the product bytes, once a piece; authorized in CLI The side ( journal It is the basis of the bits.) */
  conversationWorkflowRunArtifactReadV4(
    params: OrvletAgentConversationWorkflowRunArtifactReadParams,
  ): Promise<V4ConversationWorkflowRunArtifactReadResult>;
  /** dwf workspace transcript The list. */
  conversationWorkflowRunWorkspaceV4(
    params: OrvletAgentConversationWorkflowRunWorkspaceParams,
  ): Promise<V4ConversationWorkflowRunWorkspaceResult>;
  /** A workspace node has boundary text. */
  conversationWorkflowRunNodeResultV4(
    params: OrvletAgentConversationWorkflowRunNodeResultParams,
  ): Promise<V4ConversationWorkflowRunNodeResultResult>;
  backgroundBashOutputV4(
    params: OrvletAgentBackgroundBashOutputParams,
  ): Promise<BackgroundBashOutputResult>;
  conversationFileChangesV4(
    params: OrvletAgentConversationFileChangesParams,
  ): Promise<V4ConversationFileChangesResult>;
  conversationFileRewindPreviewV4(
    params: OrvletAgentConversationFileRewindPreviewParams,
  ): Promise<V4ConversationFileRewindPreviewResult>;
  /** Checkpoint tree (specs/checkpoints.md). Optional: older hosts do not provide it. */
  conversationCheckpointsV4?(
    params: OrvletAgentConversationCheckpointsParams,
  ): Promise<V4ConversationCheckpointsResult>;
  conversationCheckpointRestorePreviewV4?(
    params: OrvletAgentConversationCheckpointRestorePreviewParams,
  ): Promise<V4ConversationCheckpointRestorePreviewResult>;
  /** Row 3408: file state at a checkpoint (specs/trajectory-time-travel-row3408.md). Optional for older hosts. */
  conversationCheckpointFileStateV4?(
    params: OrvletAgentConversationCheckpointRestorePreviewParams,
  ): Promise<V4ConversationCheckpointFileStateResult>;
  sendConversationCommandV4(params: OrvletAgentConversationCommandParams): Promise<CommandAck>;
  queryConversationCommandsV4(params: OrvletAgentCommandsQueryParams): Promise<CommandsQueryResult>;
  attachmentBeginV4(params: OrvletAgentAttachmentBeginParams): Promise<V4AttachmentBeginResult>;
  attachmentChunkV4(params: OrvletAgentAttachmentChunkParams): Promise<V4AttachmentChunkResult>;
  attachmentCommitV4(params: OrvletAgentAttachmentTerminalParams): Promise<V4AttachmentCommitResult>;
  attachmentAbortV4(params: OrvletAgentAttachmentTerminalParams): Promise<void>;
  /** Desktop local Video has been sent source query; Distance and Web return chunked. */
  attachmentPreviewSourceV4(
    params: OrvletAgentAttachmentPreviewSourceParams,
  ): Promise<V4AttachmentPreviewSourceResult>;
  /** has been sent image/video Read only the query; connection scope Injection is reliable workspace the connection. */
  attachmentReadV4(params: OrvletAgentAttachmentReadParams): Promise<V4AttachmentReadResult>;
  /** Share to read userInput Additionally, allowing text/plain The non-media type. */
  conversationAttachmentReadV4(
    params: OrvletAgentConversationAttachmentReadParams,
  ): Promise<V4ConversationAttachmentReadResult>;
  /** Share Selection Phaseread-only userInput Additional metadata, not to read the full content. */
  conversationAttachmentStatV4(
    params: OrvletAgentConversationAttachmentStatParams,
  ): Promise<V4ConversationAttachmentStatResult>;
  /** workspace The low level ( v4/conversation/frame), renderer side by topic The cycling route. */
  onDynamicConversationFrame(
    params: OrvletAgentWorkspaceTarget,
  ): Event<ConversationTopicWireCandidate>;
  // ── sessions-index Trail (List of Activity)──
  subscribeSessionsIndexV4(
    params: OrvletAgentSessionsIndexSubscribeParams,
  ): Promise<V4SessionsIndexSubscribeResult>;
  resyncSessionsIndexV4(
    params: OrvletAgentConversationResyncParams,
  ): Promise<V4ConversationResyncResult>;
  unsubscribeSessionsIndexV4(params: OrvletAgentConversationUnsubscribeParams): Promise<void>;
  /** workspace grade sessions-index The downstream (and conversation The same notification, according to topic The first is divided). */
  onDynamicSessionsIndexFrame(
    params: OrvletAgentWorkspaceTarget,
  ): Event<SessionsIndexTopicWireCandidate>;
  // ── workspace-config The channel (configuration of the directory activity; task-index syncer of consumption)──
  subscribeWorkspaceConfigV4(
    params: OrvletAgentWorkspaceConfigSubscribeParams,
  ): Promise<V4WorkspaceConfigSubscribeResult>;
  resyncWorkspaceConfigV4(
    params: OrvletAgentConversationResyncParams,
  ): Promise<V4ConversationResyncResult>;
  unsubscribeWorkspaceConfigV4(params: OrvletAgentConversationUnsubscribeParams): Promise<void>;
  /** workspace grade workspace-config The downstream (and conversation The same notification, according to topic The first is divided). */
  onDynamicWorkspaceConfigFrame(
    params: OrvletAgentWorkspaceTarget,
  ): Event<WorkspaceConfigTopicWireCandidate>;
  /**
   * (CLI Repeated to Repeat: agent Process Change Notification (Overtime Recovery)/Repeat after the collapse).
   * v4 the subscription lives in CLI Process memory, process change is failure; subscriber ( task-index syncer and then)
   * After receiving it, it must workspaceKey Repeated subscribe, Otherwise the silence will be interrupted.
   */
  onAgentRuntimeRestarted(listener: (event: { workspaceKey: string }) => void): IDisposable;
  /**
   * Agent client in service Published after completion of registration available, current client Released after closing unavailable.
   * This is passive observer attach/detach The only life cycle signals do not express the user using the rental contract.
   */
  onAgentRuntimeLifecycle?: (
    listener: (event: OrvletAgentRuntimeLifecycleEvent) => void,
  ) => IDisposable;
  /** The crash-loop stop for this workspace's agent runtime, or null while restarts are allowed. */
  getAgentRuntimeStartBlock?(
    params: OrvletAgentWorkspaceTarget,
  ): Promise<OrvletAgentRuntimeStartBlock | null>;
  onDynamicAgentRuntimeStartBlock?(
    params: OrvletAgentWorkspaceTarget,
  ): Event<OrvletAgentRuntimeStartBlock | null>;
  /** "Try again": clears the crash-loop stop and starts the runtime once. */
  retryAgentRuntimeStart?(params: OrvletAgentWorkspaceTarget): Promise<void>;
  disposeWorkspace(params: OrvletAgentWorkspaceTarget): Promise<void>;
  disposeAll(): void;
}

export const IOrvletAgentService = createServiceDescriptor<IOrvletAgentService>(
  ServiceChannels.OrvletAgent,
);
