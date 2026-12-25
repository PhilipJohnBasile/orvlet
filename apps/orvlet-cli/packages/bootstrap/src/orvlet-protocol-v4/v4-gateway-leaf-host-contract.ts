import type { ColdSessionResumeOutcome } from "./cold-session-resume.js";
import type { SessionConfigSeed, SessionUsageSeed } from "./product-projection-leaf-types.js";
import type { PersistedEventsLoadResult, V4GatewayErrorContext } from "./v4-gateway-leaf-types.js";
import type {
  DynamicWorkflowRunArtifact,
  DynamicWorkflowRunArtifactBytes,
  DynamicWorkflowRunArtifactItem,
  DynamicWorkflowRunEvent,
  DynamicWorkflowRunSessionSummary,
  DynamicWorkflowRunWorkspaceNode,
  DynamicWorkflowRunWorkspaceNodeResult,
  MessageWithParts,
  SessionEvent,
  TurnId,
} from "@orvlet/contracts";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import type {
  BackgroundBashOutputResult,
  CommandAck,
  CommandEnvelope,
  CommandKey,
  CommandResult,
  ConversationInputIntent,
  RoutedTopicWireFrame,
  SessionSummary,
  V4AttachmentPreviewSourceResult,
  V4ConversationCheckpointFileStateResult,
  V4ConversationCheckpointRestorePreviewResult,
  V4ConversationCheckpointsResult,
  V4ConversationFileChangesResult,
  V4ConversationFileRewindPreviewResult,
  WorkspaceConfigState,
} from "@orvlet/shared/orvlet-protocol-v4";

export interface V4GatewayHost {
  readRepairBoundary?(params: import("@orvlet/shared").RepairBoundaryQuery): import("@orvlet/shared").RepairBoundaryResult;
  readRepairReceipts?(params: import("@orvlet/shared").RepairHistoryQuery): Promise<import("@orvlet/shared").RepairHistoryResult>;
  /** Whether the session is active on the host registration form (the basis for judging sessionNotFound in the inbox). */
  sessionExists(sessionId: string): boolean;
  /**
   * V4 Cold recovery of the coat. gateway With the same READY promise Covered runtime activation and projection
   * hydration; The host is responsible for the restoration record.
   */
  resumePersistedSession?(
    sessionId: string,
    resumeThoughtLevel?: string,
    workspace?: OrvletWorkspaceRef,
  ): Promise<ColdSessionResumeOutcome>;
  /**
   * The following is the physical exit (the host is responsible for submitting: stdio notification / MessagePort / ws).
   *
   * The logic fallback will surround 1MiB The upper, divided and receiving end atomic assembly boundaries; therefore, the production
   * host with testing host It must be clearly accepted physical wire, Type layers no longer allow the logic back.
   */
  emitWireFrame(frame: RoutedTopicWireFrame): void;
  /**
   * sessions-index: session → which belongs workspaceId (List of topic The key of the bar.)
   * Not accomplished (Old Host)→ sessions-index The route is not activated ( no-op), Not affecting conversation.
   */
  getSessionWorkspaceId?(sessionId: string): string | null;
  /**
   * sessions-index: the phase of a listed (non-draft) session each time its summary is published,
   * so the agent can persist it for cold-start summaries (specs/dots.md, "Terminal status after a
   * relaunch"). Called synchronously; the host must not block.
   */
  onSessionPhase?(sessionId: string, phase: string): void;
  /** sessions-index: Use meta-information for the session list createdAt/Father Session/The last moment of activity). */
  getSessionIndexMeta?(sessionId: string): {
    createdAt: number;
    lastActivityAt: number;
    parentSessionId?: string;
  } | null;
  /**
   * config Torrent: Session runtime Current Value (Model Selection)/Thinking in depth/The cooperation model).
   * The initial value of the projection cannot be written deadly — runtime start-up default model, project sustainability mode preferences, history session
   * resume The last recovery is only alive runtime by ( ModelSelected Only in switchModelConfig after
   * Supplements, the logs may not be at all), seeds are the only way they get into the projections.
   * Session returns without recording null (gateway jump over, keep the initial value empty; not achieved (Old Host)/Testing with.
   */
  getSessionConfigSeed?(sessionId: string): SessionConfigSeed | null;
  /** Read-only session creation date App Unlock, not read real-time settings or assumptions Memory The tools are used. */
  getSessionMemoryEnabled?(sessionId: string): boolean | undefined;
  /**
   * Cold recovery usage The Seed: transcript The synthesized path can only be produced 0/The default location of the window
   * ModelComplete; The host can be permanent assistant tokens / runtime snapshot Providing real water.
   * The results of the event log are kept when not achieved.
   */
  getSessionUsageSeed?(
    sessionId: string,
    persistedMessages?: MessageWithParts[],
  ): Promise<SessionUsageSeed | null> | SessionUsageSeed | null;
  /** sessions-index: Some of workspace The current meeting in the book id (Cold start snapshot to use). */
  listWorkspaceSessionIds?(workspaceId: string): string[];
  /**
   * sessions-index: draft decision—deferred Sessions that are permanent and do not send the first entry are not included in the list.
   * The previous workspace prepare route pre-builds the deferred Session (historical list) into sqlite,
   * so the deferred one is not seen; sessions-index—these ghosts are born from the live-record draft and will
   * appear as the "new task" on the sidebar; after that, sendText persistence is raised to immediate,
   * the event is naturally triggered and fanOutToIndex makes the session column. Not implemented (old host)/(test) → don't filter.
   */
  isDraftSession?(sessionId: string): boolean;
  /**
   * sessions-index: From persistence store Directly building something workspace All the sessions are a light summary (cold start seeds).
   * Not loaded (no live publisher)The session is based on it in the list; the session has been loaded by gateway using live Projects covered.
   * store Reading is asynchronous, so it may return Promise (gateway When the subscription await; synchronous stub Return to the group).
   */
  getStoredSessionSummaries?(workspaceId: string): Promise<SessionSummary[]> | SessionSummary[];
  /**
   * 3.3.6 Distance history compatibility: with accuracy task allowlist Returns strictly after recognition identity The summary.
   * Not a distance workspace return null; Failure can be reduced to a vacant group, followed by allowlist the subscription will retry.
   */
  refreshLegacySessionSummaries?(
    workspaceId: string,
    legacyTaskIds: readonly string[],
  ): Promise<SessionSummary[] | null> | SessionSummary[] | null;
  /**
   * workspace-config: Some of workspace The catalogue ( config options + slash and the order).
   * The seeds of subscription and invalidateWorkspaceConfig The regains go here.
   * Not accomplished (Old Host) / The test)→ workspace-config The route is degraded into empty directory.
   */
  getWorkspaceConfig?(
    workspaceId: string,
  ): Promise<WorkspaceConfigState | null> | WorkspaceConfigState | null;
  readBackgroundBashOutput?(sessionId: string, workId: string): Promise<BackgroundBashOutputResult>;
  /** Execution accepted Side effects of the command; return value to ACK.result (fork/createSession with sessionId). */
  executeCommand(
    envelope: CommandEnvelope,
    admission?: {
      admissionSeq: number;
      admittedAt: number;
      queueItemId: string;
      runLease?: import("./command-inbox-types.js").RunAdmissionLease;
    },
  ): Promise<CommandResult | undefined>;
  /** Enter the command before execution durable admission; Returning the same full intent of inbox pin. */
  admitCommandInput?(
    envelope: CommandEnvelope,
    admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): Promise<ConversationInputIntent | null>;
  cancelCommandInput?(
    envelope: CommandEnvelope,
    queueItemId: string,
    reason: string,
  ): Promise<void>;
  /** projection Over the operation 16MiB Time ends the present turn; the same fault The cycle is gateway It is guaranteed to be called only once. */
  terminateTurnForProjectionFault?(
    sessionId: string,
    reasonCode: "proto.payloadTooLarge",
  ): Promise<void> | void;
  /** commands/query persistence fallback; Four sources must be sourceCommandId in precise order. */
  lookupScheduledCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupTranscriptCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupTimelineCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupChildCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  lookupDiscardedCommand?(key: CommandKey): Promise<CommandAck | null> | CommandAck | null;
  /** Host run admission for commands that start runs (specs/role-budget-administration.md, "Run admission"). */
  admitRun?(envelope: CommandEnvelope): Promise<import("./command-inbox-types.js").RunAdmissionDecision | null>;
  /** transcript The Atomic promotion Synchronization fails old lazy seed, Removed again CommandInbox live pin. */
  invalidatePersistentCommandFacts?(sessionId: string): void;
  /**
   * Accepted runs of a task that never started (specs/interrupted-turns.md, "Accepted runs that
   * never started", row 3177), in admission order, each stamped with the log epoch of this run of
   * the task. Read from the durable input records; nothing is written.
   */
  listUnstartedRunRetries?(
    sessionId: string,
    logEpoch: string,
  ): Promise<import("./command-inbox-types.js").UnstartedRunRetry[]>;
  /** The durable claim of the one retry; see `CommandInboxHost.claimUnstartedRunRetry`. */
  claimUnstartedRunRetry?(
    retry: import("./command-inbox-types.js").UnstartedRunRetry,
  ): Promise<import("./command-inbox-types.js").UnstartedRunRetryClaim>;
  /**
   * Settles a run that will not be retried as discarded on restart, so `commands/query` answers
   * `fault.command.inputDiscardedOnRestart` and the client can offer the message again.
   */
  discardUnstartedRun?(run: import("./command-inbox-types.js").UnstartedRunIdentity): Promise<void>;
  /** canonical goal complete has entered projection; The host side effects must be detached, Prohibited blocking ingest. */
  onTargetCompleted?(sessionId: string, event: SessionEvent): void;
  /**
   * A cold resume finished hydrating this session's projection (specs/session-auto-reconnect.md,
   * row 2555). Detached like onTargetCompleted: the host re-evaluates side effects that only a
   * live mutation used to trigger (the restored queue's auto-drain gate).
   */
  onSessionResumed?(sessionId: string): void;
  /** Complete chunk transaction commit The next sex writing session artifact. */
  putSessionAttachment?(
    sessionId: string,
    input: { fileName: string; mime: string; bytes: Uint8Array },
  ): Promise<{ ref: string }>;
  /** has been sent image/video/PDF read-only queries; gateway complete row/ref Only after permission is allowed to enter the host. */
  resolveSessionStoredAttachmentReferences?(
    sessionId: string, input: { messageId: string; attachmentIndices: readonly number[] },
  ): Promise<Array<{
    attachmentIndex: number;
    ref?: string;
    mime: string;
    bytes?: number;
    available?: boolean;
    provenance?: "stored" | "recovered-legacy";
    prepared?: boolean;
  }>>;
  readSessionAttachment?(
    sessionId: string,
    input: {
      ref: string;
      mime: string;
      maxBytes: number;
      range?: { offset: number; limit: number; binding?: string };
      messageId?: string;
      attachmentIndex?: number;
    },
  ): Promise<{ bytes: Uint8Array; mediaType: string; totalBytes?: number; binding?: string }>;
  /** Share Choose the stage userInput Additional metadata stat; gateway Finished first row/index and authorized. */
  statSessionAttachment?(
    sessionId: string,
    input: {
      ref: string;
      mime: string;
      messageId?: string;
      attachmentIndex?: number;
    },
  ): Promise<{ totalBytes: number; mediaType: string; mtimeMs?: number }>;
  /** Desktop local Video route has been sent; gateway complete row/index Only after permission is allowed to enter the host. */
  resolveSessionAttachmentPreviewSource?(
    sessionId: string,
    input: {
      ref: string;
      mime: string;
      messageId?: string;
      attachmentIndex?: number;
    },
  ): Promise<V4AttachmentPreviewSourceResult>;
  getConversationFileChanges?(
    sessionId: string,
    targetRowId: number,
    messageIds: string[],
    targetTurnId: TurnId | null,
  ): Promise<V4ConversationFileChangesResult>;
  previewConversationFileRewind?(
    sessionId: string,
    targetRowId: number,
    messageIds: string[],
    targetTurnId: TurnId | null,
  ): Promise<V4ConversationFileRewindPreviewResult>;
  /** Checkpoint tree of a live or cold-resumed task (specs/checkpoints.md). */
  listConversationCheckpoints?(sessionId: string): Promise<V4ConversationCheckpointsResult>;
  /** Restore preview for one checkpoint id; `null` when the id is unknown. */
  previewCheckpointRestore?(
    sessionId: string,
    checkpointId: string,
  ): Promise<V4ConversationCheckpointRestorePreviewResult | null>;
  /** Row 3408: file state at a checkpoint; `null` when the id is unknown or has no file state. */
  readCheckpointFileState?(
    sessionId: string,
    checkpointId: string,
  ): Promise<V4ConversationCheckpointFileStateResult | null>;
  /**
   * workflow run The event log subpage (detal page audit page) = The session runtime No such ability
   * (dwf journal Unavailable → run service The whole is not constructed gateway According to this, the structuring ability does not support errors.
   */
  listDynamicWorkflowRunEvents?(
    sessionId: string,
    input: { runId: string; afterSequence?: number; limit?: number },
  ): Promise<DynamicWorkflowRunEvent[]>;
  /**
   * dwf run The image of the upper page (rebound after the discovery survey).
   * The absence conditions {@link listDynamicWorkflowRunEvents}.
   */
  listDynamicWorkflowRuns?(
    sessionId: string,
    input: { limit?: number },
  ): Promise<DynamicWorkflowRunSessionSummary[]>;
  /**
   * workflow run of**User Product**Read three articles together
   * The absence ( app The same condition is registered. . . the absence condition is {@link listDynamicWorkflowRunEvents}.
   *
   * ⚠ The term: artifact = The script `artifact.*` Published to the user, not run The top return value.
   */
  listDynamicWorkflowRunArtifacts?(
    sessionId: string,
    input: { runId: string },
  ): Promise<readonly DynamicWorkflowRunArtifact[] | undefined>;
  listDynamicWorkflowRunArtifactItems?(
    sessionId: string,
    input: { runId: string; artifactId: string; afterSequence?: number; limit: number },
  ): Promise<readonly DynamicWorkflowRunArtifactItem[]>;
  readDynamicWorkflowRunArtifact?(
    sessionId: string,
    input: { runId: string; artifactId: string; version: number },
  ): Promise<DynamicWorkflowRunArtifactBytes | undefined>;
  /**
   * workflow run Workspace transcript: The two are present together
   * The authorization is made on the host side ( run belonging to this session; refusal and unknown return `undefined`.
   */
  listDynamicWorkflowRunWorkspaceNodes?(
    sessionId: string,
    input: { runId: string },
  ): Promise<readonly DynamicWorkflowRunWorkspaceNode[] | undefined>;
  readDynamicWorkflowRunNodeResult?(
    sessionId: string,
    input: { runId: string; siteId: string; ordinal: number; maxBytes: number },
  ): Promise<DynamicWorkflowRunWorkspaceNodeResult | undefined>;
  /**
   * hydration: to read session persisted events rebuild the projection for a cold subscription ( fork child / resume /
   * app-restart).`synthesized=true` Not covered by the event log transcript, events It is from
   * transcript the reverse synthesis — even if there is now cold publisher (fork resume of ingest take first
   * and to build**rebuilt**, Otherwise, history will not be projected.`synthesized=false`(The full record of events is kept
   * There is already live publisher (The flow form cannot be restored to be interrupted). unrealised (Old Host) cold subscription degraded to empty projections.
   */
  loadPersistedEvents?(
    sessionId: string,
    persistedMessages?: MessageWithParts[],
  ): Promise<PersistedEventsLoadResult>;
  /** Only for low frequency life cycles and recovery judgments; high frequency event/stream trace Prohibited production logs. */
  onDebug?(message: string): void;
  onError?(scope: string, error: unknown, context?: V4GatewayErrorContext): void;
}
