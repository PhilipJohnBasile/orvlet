import type { ContextReportInput, DoctorReport } from "@orvlet/shared/session-diagnostics";
import type { BackgroundBashOutputResult } from "@orvlet/shared";
import type {
  AgentRuntime,
  ResumeSessionResult,
  TurnResult,
  WorkspaceCheckpointSummary,
  WorkspaceForkResult,
  WorkspaceGenerateTextInput,
} from "@orvlet/core";
import type { OrvletModelOption } from "@orvlet/shared";
import type { OrvletInstalledPluginData } from "../plugins.js";
import type {
  BackgroundTaskCancelResult,
  CollaborationMode,
  GoalStatus,
  InputHistoryEntry,
  InputHistoryKind,
  McpServerStatus,
  ModelSelection,
  PluginLoadOutcome,
  PluginMetadata,
  PluginReferenceCatalog,
  SessionGoal,
  SessionId,
  SkillLoadOutcome,
  ToolArtifactReadResult,
  TodoItem,
  TraceContext,
  TurnSteerResult,
  TurnInputIntentMetadata,
  ModelUsage,
  ModelToolCall,
  SupportedLocale,
  UiLocale,
  UiThemePreference,
} from "@orvlet/contracts";
import type { SessionTranscriptMessage } from "../session-transcript.js";
import type { WorkspaceHookReviewCommandResult } from "./workspace-hook-review-controller.js";
import type {
  RespondWorkspaceHookReviewInput,
  RevokeWorkspaceHookTrustInput,
  ToggleWorkspaceHookReviewItemInput,
} from "./app-options.js";
import type {
  PromptInput,
  ResumeOptions,
  SendInputOptions,
  SendInputResult,
  SteerTurnOptions,
  SubmitPromptOptions,
} from "./prompt-types.js";
import type { OrvletAppWorkflowPort } from "./app-workflow-port.js";

export interface OrvletPluginSetResult {
  enabled: boolean;
  path: string;
  plugin: PluginMetadata;
}

export interface OrvletPluginUninstallResult {
  // null Say that plugin id Current uninstalled (idempotent) no-op), Callers are advised"Not installed".
  removed: OrvletInstalledPluginData | null;
}

export interface SetLocaleResult {
  configPath: string;
  locale: SupportedLocale;
  previousLocale: SupportedLocale;
  requestedLocale: UiLocale;
  traceId: TraceContext["traceId"];
}

export interface OrvletApp extends OrvletAppWorkflowPort {

  /** The external ACP agent of this task, when it has one (specs/external-agents.md). */
  externalAgent?: import("@orvlet/contracts").ExternalAgentPort;
  /** Switches the agent of this task; null is Orvlet (specs/external-agents.md, "Switching agents"). */
  switchExternalAgent?(request: { agentId: string; useWorktree: boolean } | null): Promise<void>;
  /** Asks this task's external agent to compact its own context (specs/external-agents.md). */
  compactExternalAgent?(): Promise<void>;
  configureExternalAgentOptions?(input: { agentId: string; option?: { id: string; value: string } }): Promise<import("@orvlet/contracts").ExternalAgentSessionOptions>;
  /** Persists a task-scoped Keep choice for the current external-agent prompt. */
  dismissExternalAgentCompaction?(lastPromptAt: number): Promise<void>;
  /** Terminates the bound external agent process and starts a fresh native session (row 3109). */
  restartExternalAgent?(): Promise<void>;
  readonly sessionId: SessionId;
  readonly traceId: string;
  readonly runtime: AgentRuntime;
  respondWorkspaceHookReview(
    input: RespondWorkspaceHookReviewInput,
  ): Promise<WorkspaceHookReviewCommandResult>;
  toggleWorkspaceHookReviewItem(
    input: ToggleWorkspaceHookReviewItemInput,
  ): Promise<WorkspaceHookReviewCommandResult & { request?: unknown }>;
  revokeWorkspaceHookTrust(
    input: RevokeWorkspaceHookTrustInput,
  ): Promise<WorkspaceHookReviewCommandResult>;
  /** The soft door prohibited:Audit according to need flow,none pending The time for safety no-op */
  requestWorkspaceHookReview(input: {
    workspaceIdentity: string;
    bundleDigest: string;
  }): Promise<WorkspaceHookReviewCommandResult>;
  /**
   * Trust store After the fall session of coordinator
   * Memory mirror is not automatically updated ( per-session, Only when created load and once). Settings none task of
   * pretrust After the success of permission, server It will be workspace Apply this method and recharge the file
   * coordinator and reboot admission State, otherwise trusted Hook continued to be rejected, banner Not to update.
   */
  reloadWorkspaceHookTrust(): Promise<void>;
  close?(): Promise<void>;
  getMode(): CollaborationMode;
  getModel(): string;
  /** current-only Read the current agreement accurately Registry Models, avoid the full catalogue. */
  getCurrentModelOption?(): OrvletModelOption | undefined;
  /** read-only Registry Metadata; no option is required to be complete, nor the implementation model is linked. */
  getModelOption?(selection: ModelSelection): OrvletModelOption | undefined;
  getLocale(): SupportedLocale;
  getTheme(): UiThemePreference;
  getDefaultThoughtLevel(): string | undefined;
  getThoughtLevel(): string | undefined;
  loadSessionTranscript(): Promise<SessionTranscriptMessage[]>;
  readSubagents(input?: {
    endedCursor?: string;
    endedLimit?: number;
  }): Promise<import("@orvlet/shared").OrvletSessionSubagentsResult>;
  readSubagentTranscript(
    childSessionId: string,
  ): Promise<import("./subagent-observation.js").SubagentTranscriptSnapshot>;
  readTodos(): Promise<TodoItem[]>;
  readTarget(): Promise<SessionGoal | null>;
  setCustomSessionTitle(input: { title: string; traceContext?: TraceContext }): Promise<void>;
  readToolResultArtifact(uri: string): Promise<ToolArtifactReadResult>;
  /** chunk transaction commit The entire binary atom is stored session artifact store. */
  writePromptAttachment(input: {
    fileName: string;
    mime: string;
    bytes: Uint8Array;
  }): Promise<{ ref: string }>;
  /**
   * Read-only sharing metadata for exact persisted FileParts. A canonical same-session artifact
   * wins; a legacy part may be read only from its exact persisted reference and copied into the
   * task's artifact store. An unreadable legacy part is reported unavailable, never by path.
   */
  resolvePromptAttachmentStoredReferences?(input: {
    messageId: string; attachmentIndices: readonly number[];
  }): Promise<Array<{
    attachmentIndex: number;
    ref?: string;
    mime: string;
    bytes?: number;
    available?: boolean;
    provenance?: "stored" | "recovered-legacy";
    prepared?: boolean;
  }>>;
  /** has been sent image/video Preview: in possession session of runtime Reading inside artifact or the real path. */
  readPromptAttachment(input: {
    ref: string;
    mime: string;
    maxBytes: number;
      range?: { offset: number; limit: number; binding?: string };
    messageId?: string;
    attachmentIndex?: number;
  }): Promise<{ bytes: Uint8Array; mediaType: string; totalBytes?: number; binding?: string }>;
  /** Share Selection Phaseread-only userInput Additional metadata; not to read the full content. */
  statPromptAttachment?(input: {
    ref: string;
    mime: string;
    messageId?: string;
    attachmentIndex?: number;
  }): Promise<{ totalBytes: number; mediaType: string; mtimeMs?: number }>;
  /** Desktop local Video posted: Analysis artifact-first Local play source; otherwise keep the section read. */
  resolvePromptAttachmentPreviewSource(input: {
    ref: string;
    mime: string;
    messageId?: string;
    attachmentIndex?: number;
  }): Promise<{ kind: "local_path"; path: string; mediaType: string } | { kind: "chunked" }>;
  setTarget(input: {
    objective: string;
    /** The original user submitted goal the order; target Only remains objective, The chat line is shown according to the text. */
    displayText?: string;
    status?: GoalStatus;
    tokenBudget?: number | null;
    /** specs/model-cost-and-budgets.md "Goal budget". */
    costBudgetUsd?: number | null;
    intent?: TurnInputIntentMetadata;
  }): Promise<SessionGoal>;
  updateTargetStatus(status: GoalStatus): Promise<SessionGoal | null>;
  clearTarget(): Promise<boolean>;
  continueActiveTarget(options?: SubmitPromptOptions): Promise<TurnResult | null>;
  recordInputHistory(
    input: PromptInput,
    kind?: InputHistoryKind,
  ): Promise<InputHistoryEntry | null>;
  recallPreviousInputHistory(skip?: number): Promise<InputHistoryEntry | null>;
  /** Prompt-history search, empty with persistence off (specs/tui-v508-terminal-additions.md). */
  searchInputHistory(query: string, limit: number): Promise<InputHistoryEntry[]>;
  listModels(): OrvletModelOption[];
  listThoughtLevels(): string[];
  listPlugins(): Promise<PluginLoadOutcome>;
  setPluginEnabled(plugin: string, enabled: boolean): Promise<OrvletPluginSetResult>;
  uninstallPlugin(plugin: string): Promise<OrvletPluginUninstallResult>;
  /**
   * Session Colded Plugin Identity catalog.
   * in App When created by resolveStartupPlugins The results are constructed once and then read-only;
   * `plugins/referenceCatalog` with sessionId use this as the value then session authority.
   */
  getPluginReferenceCatalog(): PluginReferenceCatalog;
  /** current Session of AgentRuntime Skill Recovery of the cold; Recovery of cold runtime Re-discovered later */
  getSkillCatalog(): Promise<SkillLoadOutcome>;
  listMcpServers(): Promise<Record<string, McpServerStatus>>;
  /** `/context` facts for the last main-session request (specs/context-and-doctor.md). */
  readContextReportInput(): Promise<ContextReportInput>;
  readConfigProvenance(): Promise<import("@orvlet/contracts").ConfigProvenanceReport | undefined>;
  /** `/doctor`: local checks with fixes; nothing is uploaded (specs/context-and-doctor.md). */
  runDoctorChecks(): Promise<DoctorReport>;
  /** `/request`: the redacted in-memory copy of this session's last model request (specs/request-inspector.md). */
  readLastModelRequest?(): Promise<
    import("@orvlet/shared/last-model-request").LastModelRequestRecord | null
  >;
  /** `/warm-cache`: prefills this task's last engine prompt into its own partition (specs/provider-cache-controls.md). */
  warmPromptCache?(): Promise<import("@orvlet/shared/provider-cache-controls").PromptCacheWarmResult>;
  /** `/limits`: each provider's latest rate-limit headers, memory only (specs/rate-limits-and-reset.md). */
  readProviderRateLimits?(): Promise<
    import("@orvlet/shared/provider-rate-limits").ProviderRateLimitSnapshot[]
  >;
  connectMcpServer(name: string): Promise<McpServerStatus>;
  readBackgroundBashOutput(workId: string, sessionId?: string): Promise<BackgroundBashOutputResult>;
  cancelBackgroundTask?(
    taskId: string,
    options?: { traceContext?: TraceContext },
  ): Promise<BackgroundTaskCancelResult>;
  disconnectMcpServer(name: string): Promise<McpServerStatus | undefined>;
  /** MCP resources and templates of this session's connected servers (specs/mcp-resources.md). */
  listMcpResources?(serverName?: string): Promise<import("@orvlet/contracts").McpResourceListing>;
  /** MCP Apps `resources/read` on a connected server of this session (specs/mcp-apps.md). */
  readMcpAppResource?(
    serverName: string,
    uri: string,
  ): Promise<{ contents: import("@orvlet/contracts").McpResourceContent[] }>;
  listCheckpoints(options?: { limit?: number }): Promise<WorkspaceCheckpointSummary[]>;
  forkFromCheckpoint(options?: {
    sourceCommandId?: string;
    targetCheckpointId?: string;
    targetMessageId?: string;
    traceContext?: TraceContext;
  }): Promise<WorkspaceForkResult>;
  generateWorkspaceText(
    input: WorkspaceGenerateTextInput,
    options?: { abortSignal?: AbortSignal; traceContext?: TraceContext; onTextDelta?: (delta: string) => void },
  ): Promise<{
    text: string;
    selection: WorkspaceGenerateTextInput["selection"];
    finishReason: string;
    usage?: ModelUsage;
    toolCalls?: ModelToolCall[];
    /** Priced cost of this request when the model has a user-entered price (specs/model-cost-and-budgets.md). */
    costUsd?: number;
  }>;
  /** Review changes with the read-only reviewer (specs/change-review.md). */
  reviewChanges(
    input: import("@orvlet/core").ChangeReviewRequest,
    options: Omit<import("@orvlet/core").ChangeReviewOptions, "normalizeSelection">,
  ): Promise<import("@orvlet/shared/change-review").ChangeReviewResult>;
  /** One participant turn of a room (specs/model-rooms.md). */
  runRoomTurn(
    input: import("@orvlet/core").RoomTurnRequest,
    options: Omit<import("@orvlet/core").RoomTurnOptions, "normalizeSelection">,
  ): Promise<import("@orvlet/shared/model-rooms").RoomTurnResult>;
  /**
   * A selection completed by the provider registry (options and the default reasoning level of a new
   * selection), or undefined when the model is not in the registry. Used by "Retry with another model"
   * (specs/model-routing-and-review-loops.md).
   */
  completeModelSelection?(selection: ModelSelection): ModelSelection | undefined;
  testModelConnectivity(
    input: { selection: ModelSelection },
    options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<void>;
  resume(options?: ResumeOptions): Promise<ResumeSessionResult>;
  sendInput(input: PromptInput, options?: SendInputOptions): Promise<SendInputResult>;
  setMode(mode: CollaborationMode): Promise<{
    mode: CollaborationMode;
    previousMode: CollaborationMode;
    traceId: TraceContext["traceId"];
  }>;
  setModelIoFullRetentionEnabled?(enabled: boolean): void;
  setModel(
    modelId: string | ModelSelection,
    options?: {
      /**
       * Per-turn switch: when true the model changes only in memory. The selection is not
       * persisted and no modelChange notification is sent, so a turn can switch temporarily and
       * switch back.
       */
      transient?: boolean;
    },
  ): Promise<{
    model: string;
    previousModel: string;
    thoughtLevel?: string;
    traceId: TraceContext["traceId"];
  }>;
  setThoughtLevel(level: string): Promise<{
    previousThoughtLevel?: string;
    thoughtLevel: string;
    traceId: TraceContext["traceId"];
  }>;
  setLocale(locale: UiLocale): Promise<SetLocaleResult>;
  /**
   * v4 deferred queue: busy But not steerable active turn (compact / goal verifier /
   * goal continuation When the normal entry must first fall TurnSteerQueued, not because
   * runtime.steerTurn(no_active_turn/turn_not_steerable) from composer disappeared .
   */
  enqueueDeferredInput?(input: string, options?: SteerTurnOptions): Promise<TurnSteerResult>;
  steerTurn(input: string, options?: SteerTurnOptions): Promise<TurnSteerResult>;
  /** v4 queue Delete the item: By pendingInputId Remove a line entry. return to whether or not. */
  removeQueueItem(
    pendingInputId: string,
    options?: {
      reason?: "user_removed" | "promoted";
      reservationId?: string;
      traceContext?: TraceContext;
    },
  ): Promise<boolean>;
  /** sendQueuedNow The atomic elevation: reserve after normal drain/delete It is not to be consumed. */
  reserveQueueItem(
    pendingInputId: string,
    reservationId: string,
    options?: { traceContext?: TraceContext },
  ): Promise<boolean>;
  markQueueItemPromoting(
    pendingInputId: string,
    reservationId: string,
    options?: { traceContext?: TraceContext },
  ): Promise<boolean>;
  releaseQueueItemReservation(
    pendingInputId: string,
    reservationId: string,
    options?: { traceContext?: TraceContext },
  ): Promise<boolean>;
  /** v4 queue Edited by: By pendingInputId Replace the line to enter the text (Save position). return if in order. */
  editQueueItem(
    pendingInputId: string,
    newText: string,
    options?: { traceContext?: TraceContext },
  ): Promise<boolean>;
  /** v4 queue Receiving: Moving pendingInputId to beforePendingInputId before ( null=The end of the team). */
  reorderQueueItem(
    pendingInputId: string,
    beforePendingInputId: string | null,
    options?: { traceContext?: TraceContext },
  ): Promise<boolean>;
  /** v4 heldQueueDisposition=clearQueueAndSend: Clean the entire line input and return the thrown number. */
  clearQueueItems(options?: { traceContext?: TraceContext }): Promise<number>;
  /** v4 setAutoDrain: turned to queue autoDrain Authorized position (configuration of the meeting level). */
  setQueueAutoDrain(autoDrain: boolean, options?: { traceContext?: TraceContext }): Promise<void>;
  /** The suspension has been made CLI External consumption to empty: recovery core for the follow-up running queue within the drain. */
  completeExternalQueueDrain(): void;
  /** v4 setFollowupMode: turned to followup The routing mode ( queue/guide, Session level configuration. */
  setFollowupMode(
    mode: "queue" | "guide",
    options?: { traceContext?: TraceContext },
  ): Promise<void>;
  /** Connectors for this task (specs/composer-controls.md): turns one MCP server on or off for this task; returns the servers now off. */
  setTaskMcpServerEnabled(
    server: string,
    enabled: boolean,
    options?: { traceContext?: TraceContext },
  ): Promise<string[]>;
  /** Per-session context limit (row 2624): `null` clears it; returns whether it changed. */
  setContextLimit(
    tokens: number | null,
    options?: { traceContext?: TraceContext },
  ): Promise<{ changed: boolean; tokens: number | null }>;
  submitPrompt(prompt: PromptInput, options?: SubmitPromptOptions): Promise<TurnResult>;
}
