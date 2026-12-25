import type {
  ClaimLegacySessionWorkspaceInput,
  CreateSessionInput,
  ForkChildSessionMetadata,
  ForkCommitPreparation,
  ForkCommitResult,
  ListSessionsInput,
  RepairLegacyRemoteSessionWorkspaceInput,
  RepairRemoteSessionPathsInput,
  SessionInfo,
  UpdateSessionInput,
} from "./session-store-records.js";
import type { CollaborationMode } from "./session.port.js";

/** What a task deletion removed (specs/task-history-deletion.md). */
export interface SessionTreeDeletionResult {
  sessionIds: string[];
  walCleared: boolean;
  /** Private acknowledgement for the owning agent. Never sent to a client. */
  fileCleanupToken?: string;
  /** Artifacts of the deleted sessions that a surviving session (a fork) still links; their files stay. */
  linkedArtifacts?: Array<{ sessionId: string; artifactId: string }>;
  /** The links could not be read: every artifact file of the deleted sessions stays. */
  linkedArtifactsUnknown?: true;
}

/** The owning agent's storage location and the exact set of sessions it closed before deletion. */
export interface TaskFileCleanupRequest {
  storageRoot: string;
  workspacePath: string;
  expectedSessionIds: readonly string[];
}
import type {
  ConversationBranchCommitBundle,
  ForkCommitBundle,
  SharedContextImportCommitBundle,
  SharedContextImportTransition,
  TaskImportCommitBundle,
  TaskImportRefreshBundle,
} from "./session-store-bundles.js";
import type { FileDiff, SessionRevert } from "./session-store-identities.js";
import type { GoalStatus, SessionGoal } from "../tools/target.js";
import type {
  MessageId,
  PartId,
  ProjectId,
  SessionId,
} from "./shared.js";
import type { MessageInfo } from "./session-store-message-info.js";
import type { MessagePart, MessageWithParts } from "./session-store-message-parts.js";
import type { PermissionRuleset } from "./permission.port.js";
import type {
  SessionEntryInfo,
  SessionEntryType,
  SessionInputDelivery,
  SessionInputRecord,
  SessionInputStatus,
} from "./session-store-entries.js";
import type { TodoItem } from "../tools/todo.js";

export interface LocalSettingStorePort {
  getProjectPermissionMode(
    projectID: ProjectId,
  ): CollaborationMode | null | Promise<CollaborationMode | null>;
  saveProjectPermissionMode(input: {
    mode: CollaborationMode;
    projectID: ProjectId;
  }): CollaborationMode | Promise<CollaborationMode>;
}

export interface SessionStorePort {
  /** Owning runtime holds the driver exclusion lease; storage rechecks binding and other writers atomically. */
  moveSessionWorkspace?(input: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams & { projectId: string }): Promise<void>;
  createSession(input: CreateSessionInput): Promise<SessionInfo>;
  /** Creates a new session and its initial same-session entries as one storage transaction. */
  createSessionWithEntries?(input: {
    entries: SessionEntryInfo[];
    session: CreateSessionInput;
  }): Promise<SessionInfo>;
  /**
   * Hard-deletes a temporary chat's session tree and every row that references it
   * (specs/temporary-chat.md). Never used for ordinary tasks.
   */
  /** Ordinary local task deletion admitted atomically against every connection owner. */
  deleteIdleSessionTree?(sessionID: SessionId): Promise<{ sessionIds: string[] }>;
  /**
   * Deletion by the agent process that owns the task's workspace (specs/cli-task-deletion-admission.md,
   * "Deletion by the owning agent"): this connection's own read/write claims do not refuse it (the
   * caller closed those sessions first); every other live owner still does. Freed pages are zeroed
   * and the write-ahead log is checkpointed so no copy of the deleted rows remains.
   */
  deleteOwnedSessionTree?(
    sessionID: SessionId,
    options: { workspaceId?: string; fileCleanup?: TaskFileCleanupRequest },
  ): Promise<SessionTreeDeletionResult>;
  /** Acknowledge only the operation returned by this store, after all its files were handled. */
  finishSessionFileCleanup?(sessionID: SessionId, fileCleanupToken: string): Promise<void>;
  /** The session and its descendants (forks included), without loading or claiming them. */
  listSessionTree?(sessionID: SessionId): Promise<string[]>;
  /** What deleting the session removes: its descendants except forks, without claiming them. */
  listSessionDeletionTree?(sessionID: SessionId): Promise<string[]>;
  /** Artifacts of these sessions that another session still links (`orvlet-artifact://` URIs). */
  listLinkedArtifacts?(sessionIds: readonly string[]): Promise<Pick<SessionTreeDeletionResult, "linkedArtifacts" | "linkedArtifactsUnknown">>;
  /**
   * Process ids of other live connections that hold the session or a descendant open (their owner
   * claims), read without claiming it (specs/task-host-move.md, "Safe point").
   */
  liveSessionOwners?(sessionID: SessionId): Promise<number[]>;
  purgeTemporarySession?(sessionID: SessionId, options?: { storageRoot: string }): Promise<{
    sessionIds: string[];
    fileCleanupToken?: string;
  }>;
  /** legacy Compatibility with language; V4 stable/compact-edit fork Forbidden calling, united commitForkBundle. */
  createForkedSessionWithMetadata?(
    input: CreateSessionInput,
    metadata: ForkChildSessionMetadata,
  ): Promise<SessionInfo>;
  /** V4 stable/compact-edit fork The only business entrance. legacy workspace fork Not to call. */
  commitForkBundle?(bundle: ForkCommitBundle, preparation?: ForkCommitPreparation): Promise<ForkCommitResult>;
  commitConversationBranchBundle?(bundle: ConversationBranchCommitBundle): Promise<void>;
  commitTaskImportBundle?(bundle: TaskImportCommitBundle): Promise<SessionInfo>;
  commitTaskImportRefresh?(bundle: TaskImportRefreshBundle): Promise<void>;
  commitSharedContextImportBundle?(bundle: SharedContextImportCommitBundle): Promise<SessionInfo>;
  transitionSharedContextImport?(input: SharedContextImportTransition): Promise<boolean>;
  updateSession(input: UpdateSessionInput): Promise<SessionInfo>;
  getSession(sessionID: SessionId): Promise<SessionInfo | null>;
  listSessions(input?: ListSessionsInput): Promise<SessionInfo[]>;
  /**
   * using host task-index allowlist for the old distance session Added workspace identity.
   * It must be tested simultaneously id, directory and workspace_id is null, Do not overwrite an existing identity.
   */
  claimLegacySessionWorkspace?(input: ClaimLegacySessionWorkspaceInput): Promise<number>;
  /**
   * Repair has been done remote identity Writing directory/path The Single History session.
   * Requirements must be tested session id, NULL workspace_id The old directory is accurately matched, prohibiting the mass migration of routes.
   */
  repairLegacyRemoteSessionWorkspace?(
    input: RepairLegacyRemoteSessionWorkspaceInput,
  ): Promise<boolean>;
  /**
   * There is already remote identity The maintenance path to self-healing CAS.
   * Only update is possible directory, path and Single time_updated, Do not write back to other session The data.
   */
  repairRemoteSessionPaths?(input: RepairRemoteSessionPathsInput): Promise<boolean>;
  saveMessage(input: MessageInfo, copyFrom?: { sessionID: SessionId; id: string }): Promise<void>;
  removeMessage(input: { sessionID: SessionId; messageID: MessageId }): Promise<void>;
  savePart(input: MessagePart, copyFrom?: { sessionID: SessionId; id: string }): Promise<void>;
  removePart(input: { sessionID: SessionId; messageID: MessageId; partID: PartId }): Promise<void>;
  messageWithParts(input: {
    sessionID: SessionId;
    messageID: MessageId;
  }): Promise<MessageWithParts | null>;
  messages(input: { sessionID: SessionId }): Promise<MessageWithParts[]>;
  saveSessionEntry?(input: SessionEntryInfo): Promise<void>;
  /** Immutable fact append. The adapter invokes assertCurrent after its final await, before SQL. */
  appendSessionEntryOnce?(input: {
    entry: SessionEntryInfo;
    expectedDirectory: string;
    expectedWorkspaceKey: string;
    expectedBranchGeneration: number;
  }, preparation: { assertCurrent(): void }): Promise<boolean>;
  sessionEntries?(input: {
    sessionID: SessionId;
    type?: SessionEntryType | string;
  }): Promise<SessionEntryInfo[]>;
  // ── session_input Accounting (optional method, old host cannot be achieved)──
  /** admission: Entrance has been accepted/to be injected, durable Accounting and so on (with id Return to Update payload). */
  saveSessionInput?(input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  }): Promise<void>;
  /** Approval of full access: execution, fixed authority and string receipt The same thing; no schema migration. */
  commitPermissionFullAccess?(input: {
    sessionID: SessionId;
    queueItemIds: string[];
    execution: SessionEntryInfo;
    receipt: SessionEntryInfo;
    signal?: AbortSignal;
  }): Promise<void>;
  /** queue edit/rearranged durable Atomic update; only permitted modifications admitted The record. */
  updateSessionInputs?(input: {
    sessionID: SessionId;
    updates: Array<{
      delivery?: SessionInputDelivery;
      id: string;
      intent?: import("./session.port.js").TurnInputIntentMetadata;
      text?: string;
      queuePosition?: number;
    }>;
  }): Promise<void>;
  /**
   * promotion (Atomic Hard Requirements: Accounting promoted + user message/parts
   * Sustainable in the same business — to eliminate » queue consumed but transcript none user message "the orphan window.
   */
  promoteSessionInput?(input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
  }): Promise<void>;
  /**
   * Not atoms promotion The label: message The road is still on the other side of the road ( background wake of
   * synthetic notice)The new route should be priority promoteSessionInput (of atoms).
   */
  markSessionInputPromoted?(input: {
    id: string;
    sessionID: SessionId;
    promotedMessageID: MessageId;
  }): Promise<void>;
  /** The Final Concept: cancelled (user_removed and then)/ discarded (session_resumed / user_cleared). */
  settleSessionInput?(input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  }): Promise<void>;
  listSessionInputs?(input: {
    sessionID: SessionId;
    status?: SessionInputStatus;
  }): Promise<SessionInputRecord[]>;
  /** global createSession.firstInput The weight: by queue_<sourceCommandId> Find the real session. */
  getSessionInputById?(id: string): Promise<SessionInputRecord | null>;
  readTodos(input: { sessionID: SessionId }): Promise<TodoItem[]>;
  updateTodos(input: { sessionID: SessionId; todos: TodoItem[] }): Promise<void>;
  readTarget(input: { sessionID: SessionId }): Promise<SessionGoal | null>;
  setTarget(input: {
    objective: string;
    sessionID: SessionId;
    status?: GoalStatus;
    tokenBudget?: number | null;
    costBudgetUsd?: number | null;
  }): Promise<SessionGoal>;
  cloneTargetForFork?(input: {
    source: SessionGoal;
    sessionID: SessionId;
    status?: GoalStatus;
  }): Promise<SessionGoal>;
  createTarget(input: {
    objective: string;
    sessionID: SessionId;
    tokenBudget?: number | null;
  }): Promise<SessionGoal | null>;
  updateTargetStatus(input: {
    sessionID: SessionId;
    status: GoalStatus;
  }): Promise<SessionGoal | null>;
  startTargetRun?(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    startedAtMs: number;
  }): Promise<SessionGoal | null>;
  heartbeatTargetRun?(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    seenAtMs: number;
  }): Promise<SessionGoal | null>;
  finishTargetRun?(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    endedAtMs: number;
    status?: GoalStatus;
    tokensUsedDelta?: number;
  }): Promise<SessionGoal | null>;
  recoverInterruptedTargetRun?(input: { sessionID: SessionId }): Promise<SessionGoal | null>;
  accountTargetUsage(input: {
    sessionID: SessionId;
    targetID: string;
    tokensUsedDelta?: number;
    timeUsedSecondsDelta?: number;
  }): Promise<SessionGoal | null>;
  updateTargetSummaryTitle(input: {
    sessionID: SessionId;
    targetID: string;
    summaryTitle: string;
  }): Promise<SessionGoal | null>;
  clearTarget(input: { sessionID: SessionId }): Promise<boolean>;
  getProjectPermission(projectID: ProjectId): Promise<PermissionRuleset | null>;
  saveProjectPermission(input: {
    projectID: ProjectId;
    permission: PermissionRuleset;
  }): Promise<PermissionRuleset>;
  setRevert(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  }): Promise<void>;
  clearRevert(sessionID: SessionId): Promise<void>;
}
