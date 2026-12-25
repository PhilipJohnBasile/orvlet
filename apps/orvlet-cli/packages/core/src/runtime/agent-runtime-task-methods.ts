import type { ResumeInterruptedTurnOptions } from "./interruption-resume.js";
import type { SetAdvisorModelResult } from "./advisor.js";
import type { SetTaskMemoryResult, TaskMemoryState } from "./task-memory.js";
import type {
  FastModeState,
  SetFastModeResult,
  SetTaskServiceTierResult,
} from "./fast-mode.js";
import type { ApprovalReviewRequest } from "./approval-review.js";
import type { ChangeReviewOptions, ChangeReviewRequest } from "./change-review.js";
import type { ChangeReviewResult } from "@orvlet/shared/change-review";
import type { ApprovalReviewOutcome } from "../permission/reviewer/review.js";
import type { TaskServiceTierSelection } from "@orvlet/contracts";
import type {
  CollaborationMode,
  MessageId,
  ModelSelection,
  ProjectId,
  TraceContext,
  TurnInputIntentMetadata,
  ExecutionShellSelection,
} from "./deps.js";
import type { AgentRuntimeConfig, TurnResult } from "./types.js";
import type { LocalModelMemoryRequest, LocalModelMemoryTicket } from "./local-model-memory-admission.js";
import type { ProviderSlotWaitStatus } from "./provider-slot-admission.js";

export interface AgentRuntimeTaskMethods {
  getWorkerAssignmentAnchor(input: { parentSessionId: string; assignmentCommandId: string; parentBranchGeneration: number }): Promise<string | null>;
  getWorkerParentBranch(): Promise<number>;
  deliverWorkerCompletion(input: import("./methods/worker-task-completion.js").WorkerCompletionInput): Promise<import("./methods/worker-task-completion.js").WorkerCompletionDisposition>;
  lastPermissionGrantId?: string;
  beginShutdown(): void;
  /** SessionEnd hooks for a session that started; call before shutting execution down. */
  runSessionEndHooks(
    reason: "clear" | "logout" | "prompt_input_exit" | "other",
    traceContext?: TraceContext,
  ): Promise<void>;
  closeBrowserSession(): Promise<void>;
  /** PreModelSwitch hooks before the task's model changes (specs/hooks.md). */
  admitSessionModelSwitch(
    input: import("./methods/hooks-model-switch.js").ModelSwitchHookInput,
  ): Promise<import("./methods/hooks-model-switch.js").ModelSwitchAdmission>;
  /** PostModelSwitch hooks after the task's model changed. */
  completeSessionModelSwitch(
    input: import("./methods/hooks-model-switch.js").ModelSwitchHookInput,
  ): Promise<void>;
  updateConfig(
    patch: Pick<AgentRuntimeConfig, "mode" | "planEnabled" | "language" | "outputStyle" | "phoneControl" | "rewindEnabled" | "modelAnomalyGuard"> & {
      /** Automatic compaction on or off for the running session (config `features.compact`). */
      compactEnabled?: boolean;
    },
  ): void;
  /**
   * Runs a user `!command` alongside the running turn without interrupting it; its output joins the
   * model's context at the next request boundary (row 1852, specs/composer-context-references.md).
   */
  runShellCommandDuringTurn(
    command: string,
    options?: { signal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<import("./methods/concurrent-shell.js").ConcurrentShellResult>;
  /** Adds items to the transcript and model history without starting a turn (row 1856). */
  appendContextItems(
    items: readonly import("./methods/append-context.js").AppendContextItem[],
    options?: { traceContext?: TraceContext },
  ): Promise<import("./methods/append-context.js").AppendContextResult>;
  /** Whether the agent may start subagents: off, on request or proactive (specs/subagent-delegation-controls.md). */
  getSubagentDelegation(): import("../subagent/delegation.js").SubagentDelegationMode;
  setSubagentDelegation(mode: import("../subagent/delegation.js").SubagentDelegationMode): void;
  /** The task profile's generation defaults as the next model request uses them (specs/agent-profiles.md). */
  getAgentProfileGenerationDefaults(): import("@orvlet/shared").AgentGenerationDefaults | undefined;
  /** Replaces only the profile's generation defaults for the next model request; no other profile field changes. */
  setAgentProfileGenerationDefaults(defaults: import("@orvlet/shared").AgentGenerationDefaults | undefined): void;
  /** Running and total subagents and web searches of the task against their caps. */
  getSubagentLimits(): ReturnType<import("../subagent/delegation.js").SubagentBudget["snapshot"]>;
  setSubagentCaps(caps: import("../subagent/delegation.js").SubagentCapsConfig): void;
  /** Clearing the task starts the cap counts again. */
  resetSubagentLimits(): void;
  /** Applies at the next policy evaluation without interrupting an admitted compaction. */
  setAutoCompactThresholdPercent(percent: number): void;
  /** Send now (Join): the signal this turn's tool calls receive (specs/queued-prompts.md). */
  getSendNowJoinSignal(): AbortSignal;
  /** The last main-turn model request's size and time (specs/prompt-cache-idle.md). */
  getLastMainRequestUsage(): import("./methods/prompt-cache-facts.js").MainRequestUsageFact | undefined;
  /** Send now (Join): moves running Bash commands and foreground subagents to the background. */
  moveRunningWorkToBackground(): import("./methods/send-now-join.js").SendNowJoinResult;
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
  /** The task's advisor model, or undefined when off (specs/advisor-model.md). */
  getAdvisorModel(): ModelSelection | undefined;
  /** Validates, persists and applies the task's advisor model (null = off). */
  setAdvisorModel(selection: ModelSelection | null): Promise<SetAdvisorModelResult>;
  /** Model routing and review loops (specs/model-routing-and-review-loops.md); undefined when off. */
  getTaskRouting(): import("@orvlet/shared/task-routing").TaskRoutingState | undefined;
  /** Validates, persists and applies the task's routing setting (null = off). */
  setTaskRouting(
    routing: import("@orvlet/shared/task-routing").TaskRouting | null,
  ): Promise<import("./task-routing.js").SetTaskRoutingResult>;
  /** The user's message to one of this task's subagents: steers it or resumes it (specs/agent-teams.md). */
  messageSubagent(input: {
    childSessionId: string;
    message: string;
    traceContext?: TraceContext;
  }): Promise<import("./subagent-user-message.js").SubagentUserMessageResult>;
  /** Saves (or, with null, removes) the task's budget across every AI and child (row 3231). */
  setTaskAiBudget(budget: unknown): Promise<{ status: "applied"; budget: import("@orvlet/shared/ai-usage").AiTaskBudgetSetting | null }>;
  /** Turns suggestions of an AI for the next turn on or off for this task (row 3233). */
  setTaskAiSuggestions(enabled: boolean): Promise<{ status: "applied"; enabled: boolean }>;
  /** The per-task memory switch (specs/instruction-controls.md); undefined when memory is unavailable. */
  getTaskMemory(): TaskMemoryState | undefined;
  /** Persists and applies the per-task memory switch. */
  setTaskMemoryEnabled(enabled: boolean): Promise<SetTaskMemoryResult>;
  /** Backward-compatible boolean view: true means priority; false means inherit. */
  getFastMode(): FastModeState;
  /** Persists and applies the legacy boolean alias (true = priority, false = inherit). */
  setTaskFastMode(enabled: boolean): Promise<SetFastModeResult>;
  /** The task's requested processing tier (specs/session-fast-mode.md). */
  getTaskServiceTier(): TaskServiceTierSelection;
  /** Persists and applies a per-task processing-tier selection. */
  setTaskServiceTier(selection: TaskServiceTierSelection): Promise<SetTaskServiceTierResult>;
  /** Restores the memory files a memory change touched (specs/agent-memory.md). */
  undoMemoryChange(changeId: string): Promise<import("./memory-undo.js").UndoMemoryChangeResult>;
  getPendingTurnBriefIds(): string[];
  getTurnBriefs(): import("@orvlet/shared/turn-briefs").TurnBriefPreferences;
  setTurnBriefsEnabled(enabled: boolean): Promise<void>;
  generateTurnBrief(messageIds: readonly string[], modelSource?: "recorded" | "task", interrupted?: boolean): Promise<void>;
  cancelTurnBrief(attemptId: string): void;
  setTurnBriefOwner(check: () => Promise<void>): void;
  /** One model-only turn that continues after an interrupted turn (specs/interrupted-turns.md). */
  resumeInterruptedTurn(options: ResumeInterruptedTurnOptions): Promise<TurnResult>;
  /**
   * Consumes the user's denial of `toolCallId` for one fresh retry (specs/denied-action-retry.md);
   * throws `DeniedActionRetryRefusedError` when nothing may run.
   */
  admitDeniedActionRetry(
    toolCallId: string,
    actionDigest: string,
  ): Promise<import("../permission/denied-action-retry.js").AdmittedDeniedActionRetry>;
  /** The turn that runs an admitted retry once before the model is asked. */
  runDeniedActionRetryTurn(
    retry: import("../permission/denied-action-retry.js").AdmittedDeniedActionRetry,
    options?: import("./denied-action-retry-turn.js").DeniedActionRetryTurnOptions,
  ): Promise<TurnResult>;
  /** One approval review for this session (specs/approval-reviewer.md). Never throws. */
  /** Switches the agent that carries out this task (specs/external-agents.md); undefined is Orvlet. */
  configureExternalAgentOptions(input: { agentId: string; option?: { id: string; value: string } }): Promise<import("@orvlet/contracts").ExternalAgentSessionOptions>;
  switchExternalAgent(
    port: import("@orvlet/contracts").ExternalAgentPort | undefined,
    options?: { traceContext?: TraceContext; resume?: { coveredThroughMessageId: string } },
  ): Promise<void>;
  /** Asks the task's external agent to compact its own context (specs/external-agents.md). */
  compactExternalAgent(
    options?: { traceContext?: TraceContext },
  ): Promise<{ status: "compacted" | "unsupported"; message: string }>;
  /** Persists a task-scoped Keep choice for the current external-agent prompt. */
  dismissExternalAgentCompaction(options: {
    lastPromptAt: number;
    traceContext?: TraceContext;
  }): Promise<void>;
  /** Terminates the bound external agent process and starts a fresh native session (row 3109). */
  restartExternalAgent(options?: {
    traceContext?: TraceContext;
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
    request: import("./room-turn.js").RoomTurnRequest,
    options: import("./room-turn.js").RoomTurnOptions,
  ): Promise<import("@orvlet/shared/model-rooms").RoomTurnResult>;
  setExecutionState(
    input: { mode?: string; planEnabled?: boolean },
    traceContext?: TraceContext,
  ): Promise<void>;
  getSessionModelSelection(): ModelSelection | undefined;
  /**
   * Waits for memory when the session's model is served from this Mac
   * (specs/local-model-agent-aids.md); undefined when the model is not gated.
   */
  admitSessionModelMemory(
    options?: Pick<LocalModelMemoryRequest, "signal" | "onWaiting" | "onWaitTick"> & {
      /** Called once when the start waits for a free slot of its provider. */
      readonly onSlotWaiting?: (status: ProviderSlotWaitStatus) => void;
    },
  ): Promise<LocalModelMemoryTicket | undefined>;
  setSessionModelSelection(selection: ModelSelection | undefined): void;
  getProjectId(): ProjectId;
  ensureSessionPersistedForExternalActivity(
    input: string,
    options?: { traceContext?: TraceContext },
  ): Promise<void>;
  maybeStartSessionTitleGenerationFromExternalInput(
    input: string,
    options?: { goalSummaryTargetID?: string; traceContext?: TraceContext },
  ): void;
  /** renameSession: The user’s name ( titleSource=custom, The hair SessionTitleUpdated). */
  setCustomSessionTitle(input: { title: string; traceContext: TraceContext }): Promise<void>;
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
  recordPendingModelChange(input: {
    fromModel?: ModelSelection;
    fromModelLabel?: string;
    toModel: ModelSelection;
    toModelLabel: string;
  }): void;
}
