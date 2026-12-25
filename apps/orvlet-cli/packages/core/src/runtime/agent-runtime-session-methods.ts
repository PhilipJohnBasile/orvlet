import type { BackgroundBashOutputResult } from "@orvlet/shared";
import type {
  CollaborationMode,
  BackgroundTaskCancelResult,
  SessionEvent,
  Model,
  ModelSelection,
  ModelSelectionOrigin,
  PermissionBrokerRequest,
  SessionEventSink,
  SessionEventStorePort,
  SessionId,
  SessionProjection,
  SessionGoal,
  SavedWorkflowScope,
  TargetChangedPayload,
  DynamicWorkflowRunProgressPayload,
  UserInputAutoResolutionUpdatedPayload,
  SkillLoadOutcome,
  ToolCallId,
  TraceContext,
  TurnSteerInput,
  TurnInputIntentMetadata,
  TurnSteerResult,
  ToolCall,
  TurnState,
  ToolSchedule,
  ToolExecutor,
  ToolRegistry,
  ContextBuilder,
} from "./deps.js";
import type { StartSavedWorkflowRunResult } from "./methods/dynamic-workflow-run-start.js";
import type { AmendWorkflowRunSettingsInput, AmendWorkflowRunSettingsResult } from "./methods/dynamic-workflow-run-settings.js";
import type { RuntimeBackgroundStopOptions, RuntimeBackgroundStopResult } from "./methods/background.js";
import type {
  ActiveTurnInfo,
  AcquireForegroundPromotionLeaseResult,
  ContinueActiveTargetLoopOptions,
  ExecuteToolsOptions,
  ExecuteToolsResult,
  ExecuteTurnOptions,
  PromptAdmissionOptions,
  PromptAdmissionReceipt,
  ForegroundPromotionLeaseMode,
  PermissionDecisionResult,
  ResumeSessionOptions,
  ResumeSessionResult,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
  TurnResult,
} from "./types.js";
import type { ChildClientPortsContext, ClientFacingPorts } from "./helpers/child-client-ports.js";

export interface AgentRuntimeSessionMethods {
  getActiveTurnInfo(): ActiveTurnInfo | undefined;
  admitPrompt(
    input: string,
    attachments?: TurnState["attachments"],
    options?: PromptAdmissionOptions,
  ): Promise<PromptAdmissionReceipt>;
  /** Session Always used in the pool runtime busy Authority Facts, Including queue/drain/reservation. */
  hasActiveOrQueuedTurnWork(): boolean;
  /** Session Standing in the basement Bash/Agent/Workflow running The authority facts. */
  hasRunningBackgroundTasks(): boolean;
  /**
   * Session The only constant consumption runtime owned-work gather the facts.
   * Included in front/The team, registry background task, detached sidecar and memory work.
   */
  hasResidencyBlockingWork(): boolean;
  /**
   * The registration section will go beyond the current synchronic call stack runtime-owned work, The number is**This synchronic film**Increased, in promise of
   * finally Release (realized) runtime/methods/residency.ts).
   *
   * This is public because runtime outside of sidecar You should also register with the same: dwf The engine is running on session App and r,
   * Not to enter runtime task registry, Therefore, the engine is pressed during the flight session idle Closed it.”
   * Added sidecar All are registered here, not here bootstrap Another side adds a guess.
   */
  trackResidencyBlockingWork<T>(work: Promise<T>): Promise<T>;
  /**
   * Is the meeting in permanent? store. level of agreement record of draft (deferred)This is the source of fact: any runtime
   * The path to the first persistence (first input, outside activity, direct start-up wheel in the center) will allow the session to leave draft.
   */
  isSessionPersisted(): boolean;
  getActiveForegroundExecutionId(): string | undefined;
  /** When the provider last sent a raw stream event for this session's model request. */
  getLastProviderStreamActivityAt(): number | undefined;
  acquireForegroundPromotionLease(options: {
    leaseId: string;
    mode: ForegroundPromotionLeaseMode;
    promotedInputId: string;
  }): AcquireForegroundPromotionLeaseResult;
  releaseForegroundPromotionLease(leaseId: string): boolean;
  enqueueDeferredInput(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  steerTurn(input: string | TurnSteerInput): Promise<TurnSteerResult>;
  /** v4 queue Delete the item: By pendingInputId Remove the current active turn A line of entry. */
  removePendingInputById(options: {
    pendingInputId: string;
    reason: "user_removed" | "promoted";
    reservationId?: string;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  reservePendingInputById(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  markPendingInputPromoting(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  releasePendingInputReservation(options: {
    pendingInputId: string;
    reservationId: string;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  /** v4 queue Edited by: By pendingInputId Replace the line in the text (Save). */
  editPendingInputById(options: {
    pendingInputId: string;
    newText: string;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  /** v4 queue Receiving: Moving pendingInputId to beforePendingInputId before ( null=The end of the team). */
  reorderPendingInput(options: {
    pendingInputId: string;
    beforePendingInputId: string | null;
    traceContext?: TraceContext;
  }): Promise<boolean>;
  /**
   * v4 heldQueueDisposition=clearQueueAndSend The Execution:
   * All of the entries are open ( active turn The Memory + held Return to the lost number.
   */
  clearAllPendingInputs(traceContext: TraceContext): Promise<number>;
  /** v4 setAutoDrain: turned to queue autoDrain Authorization of the meeting level (session level). */
  setQueueAutoDrain(options: {
    autoDrain: boolean;
    pauseReason?: import("@orvlet/contracts").QueuePauseReason;
    traceContext?: TraceContext;
  }): Promise<void>;
  /** Suspension of the outside level FIFO Consumed to the empty, recovered running queue within the drain. */
  completeExternalQueueDrain(): void;
  /** v4 setFollowupMode: turned to followup The routing mode ( queue/guide, of the meeting level). */
  setFollowupMode(options: { mode: "queue" | "guide"; traceContext?: TraceContext }): Promise<void>;
  /** Connectors for this task: turns one MCP server on or off for this task only; returns the servers now off. */
  setTaskMcpServerEnabled(options: { server: string; enabled: boolean; traceContext?: TraceContext }): Promise<string[]>;
  /** MCP servers turned off for this task. */
  getTaskDisabledMcpServers(): string[];
  /** Per-session context limit (row 2624): `null` clears it; applies from the next model step, also while a turn runs. */
  setContextLimit(options: { tokens: number | null; traceContext?: TraceContext }): Promise<{ changed: boolean; tokens: number | null }>;
  /** The context limit set for this task, or null. */
  getContextLimit(): number | null;
  /** v4 switchModelConfig: Models are changed after supplementation ModelSelected (config/marker The project). */
  emitModelSelected(options: {
    modelSelection: ModelSelection;
    model?: Model;
    effectiveReasoningLevel?: string;
    previousModelSelection?: ModelSelection | null;
    contextLimit?: number | null;
    origin?: ModelSelectionOrigin;
    supportedThoughtLevels?: readonly string[];
    traceContext?: TraceContext;
  }): Promise<void>;
  /** v4 switchCollaborationMode: Replacement of the collaboration model after change SessionModeChanged (config.mode The project). */
  emitModeChanged(options: {
    mode: CollaborationMode;
    previousMode: CollaborationMode;
    traceContext: TraceContext;
  }): Promise<void>;
  getToolRegistry(): ToolRegistry;
  /**
   * Registered after external rewrite getTools The only user to publish it is dwf driver of submit profile when operating
   * The Guardian: Statistical profile and the actual ask Not matching time
   * typed of submit_result replacement of general statement — the same registration form was changed, and cache would continue to send the old statement to the model without failing.
   */
  invalidateToolCache(): void;
  getToolExecutor(): ToolExecutor;
  subscribeEvents(sink: SessionEventSink): () => void;
  /** Bootstrap-owned lifecycle producers append only validated session events through this durable path. */
  appendEvent(event: SessionEvent, traceContext: TraceContext): Promise<void>;
  /**
   * The external runtime A (a) to deliver the book runtime Session Events store, of class The external child
   * runtime Sharing (sharing) `subagent.ts` of `eventStore: this.eventStore`). Reasons to see
   * `methods/config.ts` The realization of the note.
   */
  getSessionEventStore(): SessionEventStorePort;
  /**
   * The external runtime seams and II: To slap the original event of the subsession to Ben runtime The external sink The collection
   * (The reserve sessionId, Notification only append).**must be in child runtime The construction is made up of it
   * `deps.eventSink`** — reasons to see `methods/config.ts` the realization of the note.
   */
  notifyExternalChildSessionEvent(input: {
    childSessionId: SessionId;
    event: SessionEvent;
    traceContext?: TraceContext;
    /**
     * When present, the child's permission requests and resolutions are also mirrored into this
     * runtime's session (attributed to the subagent), so the parent task's permission panel shows
     * and answers them (workflow actors, specs/dynamic-workflows.md "Permission mode").
     */
    interactionOrigin?: ChildClientPortsContext;
  }): Promise<void>;
  /**
   * The external runtime The Closing (III): The Closed runtime The Inter-Diplomatic Port ( permission broker +
   * provider runtime headers), It is linked runtime The client is rooted by identity. class The external child runtime
   * **must** the two ports can not be taken by themselves appOptions take — reasons to see `methods/config.ts` the realization of the note.
   */
  createChildClientPorts(context: ChildClientPortsContext): ClientFacingPorts;
  getContextBuilder(): ContextBuilder;
  /** Composer used Session Skill The same; the same runtime and frozen, runtime Recovered after reconstruction. */
  getSkillCatalog(traceContext: TraceContext): Promise<SkillLoadOutcome>;
  resumeFromStore(options?: ResumeSessionOptions): Promise<ResumeSessionResult>;
  recordTargetChanged(input: TargetChangedPayload & { traceContext: TraceContext }): Promise<void>;
  recordUserInputAutoResolutionUpdate(
    input: UserInputAutoResolutionUpdatedPayload & { traceContext?: TraceContext },
  ): Promise<void>;
  /** workflow run The progress output cycle is added (the source of the event is bootstrap of run service). */
  recordDynamicWorkflowRunProgress(
    input: DynamicWorkflowRunProgressPayload & { traceContext?: TraceContext },
  ): Promise<void>;
  /** Recovered workflow run The track of heavy arms ( registry Registration + started event + waiter + The announcement of payment). */
  trackResumedDynamicWorkflowRun(input: {
    runId: string;
    toolCallId?: string;
    name?: string;
    traceContext?: TraceContext;
  }): Promise<void>;
  /**
   * The center directly starts a stored workflow: analysis + validate + compile,
   * and clean submit start run, Falled controlOnly Start the wheel, register the background tracking.`app.startSavedWorkflow` The ability
   * Landing is achieved (registered when the port is present).
   */
  startSavedWorkflowRun(input: {
    name: string;
    scope?: SavedWorkflowScope;
    args?: Record<string, unknown>;
    turnOrigin?: import("@orvlet/shared/dec2026-audit-hardening").TurnOrigin;
    traceContext?: TraceContext;
  }): Promise<StartSavedWorkflowRunResult>;
  /**
   * GUI"“Change one” run The sub-agent model with the upper world: modify new with the same script run, Register the background tracking, put the set of rounds into the line.
   * `app.amendWorkflowRunSettings` The capacity is realized.
   */
  amendWorkflowRunSettings(
    input: AmendWorkflowRunSettingsInput,
  ): Promise<AmendWorkflowRunSettingsResult>;
  recordGoalStateChangeReminder(input: {
    text: string;
    traceContext?: TraceContext;
  }): Promise<void>;
  continueActiveTargetIfIdle(options?: {
    abortSignal?: AbortSignal;
    inputId?: string;
    intent?: TurnInputIntentMetadata;
    traceContext?: TraceContext;
    verifyBeforeContinue?: boolean;
  }): Promise<TurnResult | null>;
  continueActiveTargetLoop(options: ContinueActiveTargetLoopOptions): Promise<TurnResult | null>;
  stopActiveForegroundExecution(
    options?: StopActiveForegroundExecutionOptions,
  ): StopActiveForegroundExecutionResult;
  activatePausedTargetAfterResume(traceContext: TraceContext): Promise<SessionGoal | null>;
  executeTurn(
    input: string,
    attachments?: TurnState["attachments"],
    options?: ExecuteTurnOptions,
  ): Promise<TurnResult>;
  scheduleTools(toolCalls: ToolCall[]): Promise<ToolSchedule>;
  /** An MCP App's tool call, through the normal executor and approvals (specs/mcp-apps.md). */
  executeMcpAppToolCall(
    input: import("../mcp/mcp-apps/app-tool-call-runner.js").McpAppToolCallInput,
  ): Promise<import("../mcp/mcp-apps/app-tool-call-runner.js").McpAppToolCallOutput>;
  /** Wait for this session's MCP startup before an app reads its resource (specs/mcp-apps.md). */
  prepareMcpAppServers(): Promise<void>;
  /** Replace one MCP App mount's page-registered tools in this session's tool list (specs/mcp-apps.md, row 1621). */
  setMcpAppPageTools(
    input: import("../mcp/mcp-apps/page-tool-runtime.js").SetMcpAppPageToolsInput,
  ): { registered: string[] };
  /** A live artifact's tool call; always asks unless its per-artifact rule allows it (specs/live-artifacts.md). */
  executeLiveArtifactToolCall(
    input: import("../tool/live-artifacts/live-artifact-tool-call-runner.js").LiveArtifactToolCallInput,
  ): Promise<import("../tool/live-artifacts/live-artifact-tool-call-runner.js").LiveArtifactToolCallOutput>;
  executeTools(
    toolCalls: ToolCall[],
    schedule: ToolSchedule,
    options?: ExecuteToolsOptions,
  ): Promise<ExecuteToolsResult>;
  emitPermissionRequest(toolCallId: ToolCallId, toolName: string, riskLevel: string): Promise<void>;
  resolvePermission(toolCallId: ToolCallId, decision: PermissionDecisionResult): Promise<void>;
  getPendingPermissionRequests(): PermissionBrokerRequest[];
  getProjection(): Promise<SessionProjection>;
  readBackgroundBashOutput(workId: string, sessionId?: string): Promise<BackgroundBashOutputResult>;
  cancelBackgroundTask(
    taskId: string,
    options?: { traceContext?: TraceContext },
  ): Promise<BackgroundTaskCancelResult>;
  stopBackgroundTask(
    taskId: string,
    options: RuntimeBackgroundStopOptions,
  ): Promise<RuntimeBackgroundStopResult>;
  cancelRunningRuntimeBackgroundTasks(input: {
    reason: "subagent_cancelled";
    traceContext?: TraceContext;
  }): Promise<void>;
  sealBackgroundTaskNotifications(input: {
    reason: "subagent_terminal" | "subagent_cancelled";
    traceContext?: TraceContext;
  }): void;
}
