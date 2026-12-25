import type { ApprovalReviewRequest, ChangeReviewOptions, ChangeReviewRequest } from "./runtime-method-types.js";
import type { ChangeReviewResult } from "@orvlet/shared/change-review";
import type { ApprovalReviewOutcome } from "../permission/reviewer/review.js";
import type {
  CollaborationMode,
  Model,
  ModelInputMessage,
  ModelSelection,
  ModelUsageSummary,
  ModelStreamingPayload,
  ModelToolCall,
  ModelToolContract,
  MessageId,
  ProjectId,
  SessionEvent,
  SessionEventSink,
  SkillLoadOutcome,
  SubagentPort,
  TodoItem,
  SessionGoal,
  McpConnectionSnapshot,
  TargetChangedPayload,
  DynamicWorkflowRunProgressPayload,
  UserInputAutoResolutionUpdatedPayload,
  TraceContext,
  TurnInputIntentMetadata,
  ContextSourceSnapshot,
  TurnState,
  ToolSchedule,
  ToolExecutor,
  ToolRegistry,
  ContextBuilder,
  ExecutionShellSelection,
} from "./deps.js";
import type { ContextUsageBreakdownItem } from "@orvlet/contracts";
import type { LocalModelMemoryRequest, LocalModelMemoryTicket } from "./local-model-memory-admission.js";
import type { ProviderSlotWaitStatus } from "./provider-slot-admission.js";
import type {
  ActiveTurnInfo,
  ActiveTurnSteeringState,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  ContextUsageCategory,
  ContextUsageConfidence,
  ContextUsageMetric,
  ContextUsageMessageRoleBreakdown,
  ContextUsageSkillDetail,
  ContextUsageToolDetail,
  ContinueActiveTargetLoopOptions,
  DrainedPendingInputDiagnostics,
  ResumeSessionOptions,
  ResumeSessionResult,
  RunModelTextRequestOptions,
  RuntimeModelTextResult,
  TurnResult,
} from "./types.js";
import type { AgentRuntimeSteeringMethods } from "./internal-steering-methods.js";

export interface AgentRuntimeCoreMethods extends AgentRuntimeSteeringMethods {
  updateConfig(
    patch: Pick<AgentRuntimeConfig, "mode" | "planEnabled" | "language" | "outputStyle" | "phoneControl" | "rewindEnabled" | "modelAnomalyGuard"> & {
      /** Automatic compaction on or off for the running session (config `features.compact`). */
      compactEnabled?: boolean;
    },
  ): void;
  setAutoCompactThresholdPercent(percent: number): void;
  /** Send now (Join): the signal this turn's tool calls receive (specs/queued-prompts.md). */
  getSendNowJoinSignal(): AbortSignal;
  /** The last main-turn model request's size and time (specs/prompt-cache-idle.md). */
  getLastMainRequestUsage(): import("./runtime-method-types.js").MainRequestUsageFact | undefined;
  /** Send now (Join): moves running Bash commands and foreground subagents to the background. */
  moveRunningWorkToBackground(): import("./runtime-method-types.js").SendNowJoinResult;
  setAutoCompactStrategy(strategy: import("@orvlet/shared").AutoCompactStrategy): void;
  setAttachmentTokenBudget(budget: number | null): void;
  setContextHandoffMaxChars(chars: number | null): void;
  initializeSessionShellEnvironmentIfNeeded(
    selection: ExecutionShellSelection | (() => ExecutionShellSelection),
  ): boolean;
  getSessionShellSelection(): ExecutionShellSelection | undefined;
  getMode(): CollaborationMode;
  getPlanEnabled(): boolean;
  grantPermissionFullAccess(interactionId: string, signal?: AbortSignal): Promise<string>;
  /** One approval review for this session (specs/approval-reviewer.md). Never throws. */
  configureExternalAgentOptions(input: { agentId: string; option?: { id: string; value: string } }): Promise<import("@orvlet/contracts").ExternalAgentSessionOptions>;
  switchExternalAgent(
    port: import("@orvlet/contracts").ExternalAgentPort | undefined,
    options?: { traceContext?: import("@orvlet/contracts").TraceContext; resume?: { coveredThroughMessageId: string } },
  ): Promise<void>;
  /** Asks the task's external agent to compact its own context (specs/external-agents.md). */
  compactExternalAgent(
    options?: { traceContext?: import("@orvlet/contracts").TraceContext },
  ): Promise<{ status: "compacted" | "unsupported"; message: string }>;
  dismissExternalAgentCompaction(options: {
    lastPromptAt: number;
    traceContext?: import("@orvlet/contracts").TraceContext;
  }): Promise<void>;
  restartExternalAgent(options?: {
    traceContext?: import("@orvlet/contracts").TraceContext;
  }): Promise<{ status: "restarted"; sessionId?: string; message: string }>;
  reviewApprovalRequest(
    request: ApprovalReviewRequest,
    options?: { signal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<ApprovalReviewOutcome>;
  /** Review changes with the read-only reviewer (specs/change-review.md). */
  reviewChanges(
    request: ChangeReviewRequest,
    options: ChangeReviewOptions,
  ): Promise<ChangeReviewResult>;
  /** One participant turn of a room (specs/model-rooms.md). */
  runRoomTurn(
    request: import("./runtime-method-types.js").RoomTurnRequest,
    options: import("./runtime-method-types.js").RoomTurnOptions,
  ): Promise<import("@orvlet/shared/model-rooms").RoomTurnResult>;
  setExecutionState(
    input: { mode?: string; planEnabled?: boolean },
    traceContext?: TraceContext,
  ): Promise<void>;
  getSessionModelSelection(): ModelSelection | undefined;
  admitSessionModelMemory(
    options?: Pick<LocalModelMemoryRequest, "signal" | "onWaiting" | "onWaitTick"> & {
      /** Called once when the start waits for a free slot of its provider. */
      readonly onSlotWaiting?: (status: ProviderSlotWaitStatus) => void;
    },
  ): Promise<LocalModelMemoryTicket | undefined>;
  setSessionModelSelection(selection: ModelSelection | undefined): void;
  getProjectId(): ProjectId;
  setWorkingDirectory(cwd: string): void;
  ensureSessionPersistedForExternalActivity(
    input: string,
    options?: { traceContext?: TraceContext },
  ): Promise<void>;
  maybeStartSessionTitleGenerationFromExternalInput(
    input: string,
    options?: { goalSummaryTargetID?: string; traceContext?: TraceContext },
  ): void;
  setCustomSessionTitle(input: { title: string; traceContext: TraceContext }): Promise<void>;
  recordUserInputAutoResolutionUpdate(
    input: UserInputAutoResolutionUpdatedPayload & { traceContext?: TraceContext },
  ): Promise<void>;
  recordDynamicWorkflowRunProgress(
    input: DynamicWorkflowRunProgressPayload & { traceContext?: TraceContext },
  ): Promise<void>;
  maybeStartGoalSummaryTitleGeneration(
    input: string,
    targetID: string,
    options?: { traceContext?: TraceContext },
  ): boolean;
  recordExternalUserPrompt(
    input: string,
    options?: {
      goalSummaryTargetID?: string;
      /** Text the session and goal titles are generated from; defaults to the canonical input. */
      titleInput?: string;
      traceContext?: TraceContext;
      intent?: TurnInputIntentMetadata;
    },
  ): Promise<MessageId>;
  getActiveTurnInfo(): ActiveTurnInfo | undefined;
  createDefaultSubagentPort(deps: AgentRuntimeDeps): SubagentPort | undefined;
  getTools(model?: Model): ModelToolContract[];
  invalidateToolCache(): void;
  getToolRegistry(): ToolRegistry;
  getToolExecutor(): ToolExecutor;
  subscribeEvents(sink: SessionEventSink): () => void;
  getContextBuilder(): ContextBuilder;
  ensureContextInitialized(traceContext: TraceContext, model?: Model): Promise<void>;
  getSkillCatalog(traceContext: TraceContext): Promise<SkillLoadOutcome>;
  createContextBuilderFromSnapshot(
    snapshot: ContextSourceSnapshot,
    memoryRoot?: string,
    options?: { memoryIndexContent?: string; model?: Model; persistEnvInfo?: boolean },
  ): ContextBuilder;
  loadProjectMemoryRoot(traceContext: TraceContext): Promise<string | undefined>;
  logMemorySkipped(
    traceContext: TraceContext,
    reason: string,
    context?: Record<string, unknown>,
  ): void;
  injectPluginReferenceReminderFromTurn(
    userInput: string,
    traceContext: TraceContext,
    toolDisallowlist?: readonly string[],
  ): Promise<void>;
  injectComposerContextFromTurn(
    userInput: string,
    traceContext: TraceContext,
    signal: AbortSignal,
    toolDisallowlist?: readonly string[],
  ): Promise<void>;
  startMcpStartup(traceContext: TraceContext): Promise<McpConnectionSnapshot> | undefined;
  initializeMcp(traceContext: TraceContext): Promise<void>;
  discoverSkillsForContext(traceContext: TraceContext): Promise<SkillLoadOutcome | undefined>;
  createConfigOnlyContextSnapshot(workingDirectory: string): ContextSourceSnapshot;
  initializeMessageHistoryFromContext(
    contextBuilder: ContextBuilder,
    traceContext: TraceContext,
  ): void;
  extractToolCallsFromResult(result: any): ModelToolCall[];
  shouldStreamModelText(): boolean;
  runModelTextRequest(options: RunModelTextRequestOptions): Promise<RuntimeModelTextResult>;
  logContextUsageSnapshot(
    options: RunModelTextRequestOptions,
    snapshot?: Record<string, unknown>,
  ): void;
  logModelRequestSteeringContext(options: {
    activeTurn?: ActiveTurnSteeringState;
    drained?: DrainedPendingInputDiagnostics;
    messages: ModelInputMessage[];
    modelStepCount: number;
    traceContext: TraceContext;
  }): void;
  buildModelMessageTailDiagnostics(
    messages: ModelInputMessage[],
    limit?: unknown,
  ): Array<Record<string, unknown>>;
  buildContextUsageSnapshot(options: RunModelTextRequestOptions): Record<string, unknown>;
  buildContextUsageBreakdownFromSnapshot(
    snapshot: Record<string, unknown>,
  ): ContextUsageBreakdownItem[];
  buildContextUsageCategory(
    name: ContextUsageCategory["name"],
    source: ContextUsageCategory["source"],
    metric: ContextUsageMetric,
  ): ContextUsageCategory;
  buildToolUsageDetail(tool: ModelToolContract): ContextUsageToolDetail;
  buildSkillUsageDetails(): ContextUsageSkillDetail[];
  buildMessageRoleBreakdown(
    messages: RunModelTextRequestOptions["messages"],
  ): ContextUsageMessageRoleBreakdown[];
  estimatedMetric(content: string, confidence: ContextUsageConfidence): ContextUsageMetric;
  estimatedMetricFromKnown(
    chars: number,
    tokens: number,
    confidence: ContextUsageConfidence,
  ): ContextUsageMetric;
  sumMetrics(
    values: Array<Pick<ContextUsageMetric, "chars" | "tokens">>,
    confidence: ContextUsageConfidence,
  ): ContextUsageMetric;
  emitModelStreamingEvent(
    payload: ModelStreamingPayload,
    traceContext: TraceContext,
    events: SessionEvent[],
  ): Promise<void>;
  isProjectMemoryEnabled(): boolean;
  drainMemoryExtractions(timeoutMs?: number | null): Promise<void>;
  toScheduleState(schedule: ToolSchedule): TurnState["scheduledTools"];
  resumeFromStore(options?: ResumeSessionOptions): Promise<ResumeSessionResult>;
  readSessionTodosForContext(traceContext: TraceContext): Promise<TodoItem[]>;
  readSessionTargetForContext(traceContext: TraceContext): Promise<SessionGoal | null>;
  injectTargetStateIntoMessageHistory(target: SessionGoal | null): void;
  recordTargetChanged(input: TargetChangedPayload & { traceContext: TraceContext }): Promise<void>;
  recordGoalStateChangeReminder(input: {
    text: string;
    traceContext?: TraceContext;
  }): Promise<void>;
  continueActiveTargetIfIdle(options?: {
    traceContext?: TraceContext;
    abortSignal?: AbortSignal;
    inputId?: string;
    intent?: TurnInputIntentMetadata;
    verifyBeforeContinue?: boolean;
  }): Promise<TurnResult | null>;
  continueActiveTargetLoop(options: ContinueActiveTargetLoopOptions): Promise<TurnResult | null>;
  targetContinuationCandidate(traceContext: TraceContext): Promise<SessionGoal | null>;
  accountTargetTurnCompletion(input: {
    inputID: string;
    startedAtMs: number;
    startedTarget: SessionGoal | null;
    traceContext: TraceContext;
    usage?: ModelUsageSummary;
  }): Promise<void>;
  startTargetTurnAccounting(input: {
    inputID: string;
    startedAtMs: number;
    startedTarget: SessionGoal | null;
    traceContext: TraceContext;
  }): Promise<SessionGoal | null>;
  heartbeatTargetTurnAccounting(input: {
    inputID: string;
    seenAtMs: number;
    startedTarget: SessionGoal | null;
    traceContext: TraceContext;
  }): Promise<void>;
  finishTargetTurnAccounting(input: {
    inputID: string;
    endedAtMs: number;
    startedTarget: SessionGoal | null;
    status?: "paused" | "budget_limited";
    tokensUsedDelta?: number;
    traceContext: TraceContext;
  }): Promise<SessionGoal | null>;
  pauseActiveTargetForCancellation(traceContext: TraceContext): Promise<void>;
  activatePausedTargetAfterResume(traceContext: TraceContext): Promise<SessionGoal | null>;
}
