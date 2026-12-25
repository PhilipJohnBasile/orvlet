import type { GitWorktreeReadiness, RepairReceipt } from "@orvlet/shared";
// Native v4 lifecycle core capability contract (the original re-edited version)
//
// Conventions (not a bridge):
// - This directory is the native implementation of the commands: decision logic (steer dispatch / draft creation / abort lifecycle /
//   goal-pause barrier) driven directly in the handler by the core (OrvletApp / runtime), without the legacy protocol op.
// - The session registration record still belongs to the host: passed via V4CommandCoreHost's "structured narrow view"
//   OrvletProtocolSessionRecord (the same object is referenced, field changes are visible bidirectionally, and no second registration is produced).
// - Environment capabilities (model readiness) / legacy broadcast / shell parsing) are injected: the old protocol binder during the transition period
//   provides the implementation, alongside the old protocol lifecycle — each layer is marked on its transition into residence, and new layers must be marked as well.
import type {
  SessionTaskType,
  StableForkGoalBoundaryMetadata,
  TraceContext,
} from "@orvlet/contracts";
import type {
  AttachmentRef,
  CommandAck,
  CommandEnvelope,
  CommandPayloadMap,
  ConversationInputIntent,
  QueueItem,
  StableForkTarget,
  StableForkTargetResolution,
  ConversationRowTarget,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletApp } from "../../app/types.js";
import type { V4InteractionRegistry } from "../interaction-registry.js";
import type {
  ConversationEditTarget,
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
} from "../product-projection.js";

/** Minimal logging surface (structured fields go directly to the host logger). */
export interface V4CommandLogger {
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
}

export type V4QueueItemCommand = QueueItem;

export type V4StableForkTargetResolution =
  | {
      ok: true;
      target: StableForkTarget;
      goalBoundary: StableForkGoalBoundaryMetadata;
    }
  | Extract<StableForkTargetResolution, { ok: false }>;

/**
 * A structured narrow view of the previous OrvletProtocolSessionRecord (declaring only the fields the command layer needs).
 * Structurally compatible: the binder takes the old record object directly; v4's own session registration is provided by a similar object afterward.
 */
export interface V4SessionRecordView {
  app: OrvletApp;
  /**
   * The session-root traceContext (traceId is the sessionId and corresponds to the whole task chain).
   * Command-level runtime methods supplement the core; they are not traced midway, nor traced by another route.
   * The previous record already carried this field, so the narrow view passed it through directly.
   */
  traceContext: TraceContext;
  workspace: { workspacePath: string; workspaceIdentity?: string; workspaceKey?: string };
  /** What draft means: deferred = the first message is not sent and sqlite is not entered; on the first send it is promoted to immediate. */
  persistence: "immediate" | "deferred";
  /** Temporary chat (specs/temporary-chat.md): purged when closed, never forked. */
  temporary?: true;
  /** active turn lock: Present = a turn is in progress (sendText goes to steer dispatch, stop has a target). */
  activeAbortController?: AbortController;
  /** ready lock: released, but state mutations still hold references to record/runtime. */
  residencyFinalizationCount?: number;
  /** An automation-driven turn currently in progress; only exists while a turn is running. */
  activeAutomationId?: string;
  /** Recovery failure warning: refusing new when existing turn (Historical damage cannot be continued in silence). */
  restoreWarning?: { message: string; type: string };
  taskType?: SessionTaskType;
}

/** Row #3402: latest real-user turn eligible for Esc-to-reclaim when zero assistant tokens/tools arrived. */
export interface UnstartedTurnReclaimTarget {
  readonly transcriptMessageId: string;
  readonly turnId: string;
  readonly inputKind: "sendText" | "sendGoalCommand";
  readonly text: string;
  readonly attachments: readonly AttachmentRef[];
}

export interface V4CommandCoreHost {
  rejectScheduledAdmission?(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<void>;
  persistScheduledAdmission?(operation: import("@orvlet/shared/scheduled-delivery").ScheduledRunOperation): Promise<void>;
  /** Session Find (referenced to same object in the registration form; no return undefined → handler to refuse). */
  getRecord(sessionId: string): V4SessionRecordView | undefined;
  /** Admitted Host-owned repair observation; the binder and store recheck this same record. */
  appendRepairReceipt?(record: V4SessionRecordView, receipt: RepairReceipt): Promise<{ receiptId: string; inserted: boolean }>;
  assertRepairOwner?(record: V4SessionRecordView, owner: import("@orvlet/shared").RepairPromptOwner): void;
  logger?: V4CommandLogger;
  /**
   * Throws while the terminal drives the task (specs/terminal-handoff.md). Runs after admission,
   * before any handler, so CommandInbox admission order is unchanged.
   */
  assertSessionNotDrivenElsewhere?(sessionId: string): Promise<void>;
  /**
   * Re-reads the task's profile and applies only its generation defaults (specs/agent-profiles.md).
   * Resolves true when the task's defaults changed, false when nothing changed or no profile applies.
   */
  refreshAgentProfileDefaults?(sessionId: string): Promise<boolean>;

  // ── v4 Indigenous capacity (not transitional coat)────────────────────────────────
  /** queue The full authority intent; sendQueuedNow Do not degrade to text-only to reboot. */
  getQueueItem?(sessionId: string, queueItemId: string): V4QueueItemCommand | null;
  /** typed maintenance The order is heavy; the judgment comes from the same projection queue, Not to keep the side of the gathering. */
  hasQueueItemKind?(sessionId: string, kind: QueueItem["kind"]): boolean;
  /** guide eligibility: Just stop there ordinary queue; There is already guide It is permitted to continue FIFO admission. */
  hasQueuedDelivery?(sessionId: string, delivery: "guide" | "queue"): boolean;
  getQueueLength?(sessionId: string): number;
  /** timeline/child No such user message Successful side effects are constantly considering the facts. */
  recordPersistentCommandFact?(
    sessionId: string,
    source: "timeline" | "child",
    ack: CommandAck,
    metadata?: Record<string, unknown>,
  ): Promise<void>;
  /** createSession.firstInput / selection side firstInput with ordinary send shared durable admission The border. */
  admitInputCommand?(
    envelope: CommandEnvelope,
    sessionId: string,
    admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): Promise<ConversationInputIntent | null>;
  cancelInputCommand?(sessionId: string, queueItemId: string, reason: string): Promise<void>;
  discardSharedContext?(sessionId: string, contextId: string): Promise<boolean>;
  /**
   * Current input routing mode (data source) = v4 projected inputRouting.mode).
   * sendText/sendGoalCommand of held choice The judgment ( heldQueueInputRequiresChoice)Depends on it to determine whether to carry it heldQueueDisposition.
   * Session No Project (No Event)→ null (according to the held to be dealt with).
   */
  getInputRoutingMode?(
    sessionId: string,
  ): "startNow" | "enqueue" | "guide" | "reject" | "choice" | null;
  /** runtime event notification Then wait for the goal event Really completed reorder drain + projection apply. */
  waitForProjectionEventCommit?(
    sessionId: string,
    eventId: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  /**
   * rowId → Authority messageId (Source of data = v4 projected rowId→messageId The translation table).
   * History Compatibility Question: Projects rowId (assistant Translated into
   * transcript of messageId. Not translated (no) assistant to/Late to rowId)→ null → handler
   * reject, Never silent down latestCheckpoint (will fork/rewind The wrong point).
   */
  getMessageIdForRow?(sessionId: string, rowId: number): string | null;
  /** row.actions/CommandInbox/handler The only shared row target resolver. */
  resolveRowActionTarget?(
    sessionId: string,
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution | null;
  /**
   * rowId → which belongs product turn all within transcript messageId (The document is cancelled).
   * multiple parts assistant / Many of checkpoint It must be given once core, Avoid the removal of only the last document.
   */
  getMessageIdsForTurnRow?(sessionId: string, rowId: number): string[];
  /** Message ids of the row's turn and every later turn (file rewind for an edited earlier prompt). */
  getMessageIdsFromTurnRow?(sessionId: string, rowId: number): string[];
  /**
   * core The side test: fork The last part of each round.
   * true=It is a round; false=The middle ( reject); null=No projections/Unknown (processed by translation failure).
   */
  isLatestAssistantSegmentRow?(sessionId: string, rowId: number): boolean | null;
  /** The only stable fork resolver: projection The door + transcript Permanent anchor/fallback. */
  resolveStableForkTarget?(sessionId: string, rowId: number): Promise<V4StableForkTargetResolution>;
  /**
   * latestAssistantRetryOnly core Side of Defense: retryTurn It is only the last one in the current project
   * assistantText row. false/null All of handler Refuse to avoid the old client UI.
   */
  isLatestRetryAssistantRow?(sessionId: string, rowId: number): boolean | null;
  /**
   * Whether an editUserQuery target is editable now: the latest real prompt, or an earlier one of a
   * finished turn while idle (specs/conversation-actions.md). false/null: the handler refuses.
   */
  isLatestEditableUserRow?(sessionId: string, rowId: number): boolean | null;
  /** The projected interrupted turn (specs/interrupted-turns.md); null when none. */
  getTurnInterruption?(
    sessionId: string,
  ): import("@orvlet/shared/orvlet-protocol-v4").TurnInterruptionSnapshotState | null;
  /** Writes the resolution entry of an interruption, then publishes that it is gone. */
  resolveTurnInterruption?(
    sessionId: string,
    anchorMessageId: string,
    resolution: "resumed" | "discarded",
  ): Promise<void>;
  /**
   * Restores the files of the interrupted turn to its start, or undoes that restore, then
   * re-detects and publishes the interruption (specs/interrupted-turns.md).
   */
  restoreTurnInterruptionFiles?(
    sessionId: string,
    anchorMessageId: string,
    target: "turnStart" | "undo",
  ): Promise<{ changedCount: number }>;
  /** Row #3402: resolves the latest real-user turn only if zero assistant tokens or tool calls arrived. */
  resolveUnstartedTurnForReclaim?(
    sessionId: string,
    expectedTurnId?: string,
  ): Promise<UnstartedTurnReclaimTarget | null>;
  /** rowId → product turnId (editUserQuery none assistant anchor Time to check store to use). */
  getTurnIdForRow?(sessionId: string, rowId: number): string | null;
  /**
   * restoreWarning Current Process: Current Process Registry Is the available model published?
   * binder The host does not support → It is unhealthy, it is rejected.
   */
  hasUsableRuntimeModelTarget?(record: V4SessionRecordView): boolean;
  /**
   * rowId → which belongs turn of rewind The Point messageId (The source of data).
   * editUserQuery targets user the (user the row has no messageId), rewind needed messageId —
   * Use with turn within assistant to do messageId Do the point.
   */
  getTurnRewindAnchor?(sessionId: string, rowId: number): string | null;
  /**
   * running latest edit in assistant anchor fallback before it appears:
   * stop After the row which belongs turn Reviews sessionStore In the real user messageId.
   */
  resolveUserMessageIdForRow?(sessionId: string, rowId: number): Promise<string | null>;
  /**
   * retryTurn The original prompt The analysis: assistant messageId → parentID (user The news)→ The text.
   * Source of data = core sessionStore (transcript authority, not old agreement — binder realized only
   * because deps Injection point in the host; v4 Follow the session registration host The original possessions.
   * Not found (no found) parent / none store)→ null → handler Not to be repeated.
   */
  resolveTurnUserPrompt?(sessionId: string, assistantMessageId: string): Promise<string | null>;
  /** assistant The feedback is first sustainable transcript metadata, Publish the same again entity The projecting event. */
  setAssistantFeedback?(
    sessionId: string,
    input: {
      entityId: string;
      messageId: string;
      feedback: "like" | "dislike" | null;
    },
  ): Promise<void>;
  /**
   * Interaction Reply Register ( v4 Indigenous infrastructure, non-transition bonds): interaction-broker Started
   * The reverse request ( permission/AskUserQuestion)time registration deferred, resolveInteraction Commandment
   * Reply to this. binder injection and broker the same example; the type can be selected only for the test folder —
   * Uninjected treatment (idempotent successfully closed).
   */
  interactions?: V4InteractionRegistry;

  // ── The transitional period ( legacy Compatible window─────────────────────────
  /**
   * turn Model checked before running (proof)/catalog to analyze).
   * The Old Agreement binder The realization ( ensureSessionModelAvailableForNextTurn);
   * to stay: core app After the layer self-holding model is analyzed, it replaces the coat.
   */
  ensureModelReady?(record: V4SessionRecordView): Promise<void>;
  getWorkspaceSetupReadiness?(record: V4SessionRecordView, wait?: boolean): Promise<GitWorktreeReadiness | null>;
  watchWorkspaceSetup?(record: V4SessionRecordView): void;
  /**
   * Cut the model Agent process Registry The test objective Provider. The ordinary model command only carries Selection,
   * Therefore, it cannot be received or installed here Host Run a quick picture.
   */
  ensureProviderAvailable?(
    sessionId: string,
    providerId: string,
  ): Promise<{ available: boolean; reason?: string }>;
  /**
   * legacy The Radio ( state.updated + record.stateRevision): The Old Contract Consumer (Side Bar)/The task index)
   * It still perceives the state of change before the side bar migration is completed. v4 Projects yourself gateway event ingest,
   * It is not dependent on the band; the old radio mechanism receives the band when it comes to it.
   */
  afterLegacyStateMutation?(record: V4SessionRecordView, reason: string): Promise<void>;
  /** Rebuilds the conversation projection from the transcript (checkpoint restore/redo). */
  rebuildConversationProjection?(sessionId: string): Promise<void>;
  /**
   * Session Close ( deleteSession Execution: The Return of the Event → app.close → Remove the registration → gateway and the canal).
   * Transition pattern: session registration is performed by the old agreement host binder In line with the old order (the old order) closeSession op,
   * see orvlet-protocol/server-operations.ts); v4 After the self-holding session registration, the collection is originally achieved.
   */
  closeSession?(sessionId: string): Promise<void>;
  /**
   * session creation ( createSession The Execution: record established/The incident link/model catalog synchronous/
   * failure cleanup, all coupled to the legacy protocol host). binder Implementing the old createSession op;
   * v4 After self-holding session registration, the original achieved to replace this stick.
   * Decisions of Law ( draft persistence / firstInput Stay in the original handler, Not in the coat.
   */
  createSessionRecord?(params: {
    workspaceId: string;
    mcpServers?: CommandPayloadMap["createSession"]["mcpServers"];
    /** Inherited MCP servers (specs/config-inheritance.md). */
    inheritedMcpServers?: CommandPayloadMap["createSession"]["inheritedMcpServers"];
    /**
     * host determined dynamic work flow of gray door;
     * The lack of state returns to the process level workspace The conclusion is still fail-closed.
     */
    dynamicWorkflowEnabled?: boolean;
    /** Temporary chat (specs/temporary-chat.md). */
    temporary?: true;
    /** Started from a paired phone (row 1936). */
    startedFromDispatch?: true;
    /** Main-agent profile id (specs/agent-profiles.md). */
    agentProfile?: string;
    /** Permission profile request (specs/permission-profiles.md). */
    permissionProfile?: import("@orvlet/shared/permission-profiles").PermissionProfileRequest;
    /** External ACP agent (specs/external-agents.md). */
    externalAgent?: { agentId: string; useWorktree: boolean; nativeSessionId?: string; executionRole?: "text-only" | "read-only" };
  }): Promise<{ sessionId: string }>;
  /** Create hidden from parent session stable selection_side_chat child. */
  createSelectionSideSession?(
    sessionId: string,
    options: {
      sourceCommandId: string;
      revisionAtDecision: number;
      modelSelection?: NonNullable<
        CommandPayloadMap["createSelectionSideSession"]["firstInput"]
      >["modelSelection"];
    },
  ): Promise<{ sessionId: string }>;
  /** conversation-only stable fork; must not stop parent, rewind workspace or copying active work/queue. */
  forkStableConversation?(
    sessionId: string,
    options: {
      target: StableForkTarget;
      goalBoundary: StableForkGoalBoundaryMetadata;
      sourceCommandId: string;
      revisionAtDecision: number;
    },
  ): Promise<{ forkedSessionId: string }>;
  /** @deprecated Old host structure only; new editUserQuery Never call, clearly forkAssistant not affected. */
  forkConversationBeforeInput?(
    sessionId: string,
    options: {
      editTarget: ConversationEditTarget;
      envelope: CommandEnvelope;
      admission: { admissionSeq: number; admittedAt: number; queueItemId: string };
    },
  ): Promise<{ forkedSessionId: string }>;
  /** bundle After submitted runtime Synchronization Start Failure: Remember Only child failure, parent fork ACK preserve accepted. */
  recordForkStartFailure?(
    sessionId: string,
    envelope: CommandEnvelope,
    error: unknown,
  ): Promise<void>;
}
