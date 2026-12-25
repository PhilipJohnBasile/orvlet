import type {
  SessionEvent,
  MessageId,
  ModelSelection,
  SessionId,
  TraceContext,
  TurnId,
} from "./deps.js";
import type {
  ModelConnectivityTestInput,
  WorkspaceGenerateTextInput,
  WorkspaceGenerateTextResult,
} from "./methods/workspace-generate-text.js";
import type {
  ConversationBeforeInputForkOptions,
  ConversationRewindResult,
  SelectionSideChatCreateOptions,
  StableConversationForkOptions,
  WorkspaceCheckpointSummary,
  WorkspaceFileRewindApplyResult,
  WorkspaceFileRewindPreview,
  WorkspaceForkResult,
} from "./types.js";
import type {
  CheckpointFileStateResult,
  CheckpointRestoreApplyResult,
  CheckpointRestorePreview,
  CheckpointTreeResult,
} from "./methods/checkpoint-tree.js";
import type { CheckpointExternalEditChoice, CheckpointRestoreMode } from "./helpers/checkpoint-tree-plan.js";

export interface AgentRuntimeWorkspaceMethods {
  getSessionId(): SessionId;
  listWorkspaceCheckpoints(options?: { limit?: number }): Promise<WorkspaceCheckpointSummary[]>;
  forkWorkspaceFromCheckpoint(options?: {
    abortSignal?: AbortSignal;
    forkedSessionId?: SessionId;
    sourceCommandId?: string;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    traceContext?: TraceContext;
  }): Promise<WorkspaceForkResult>;
  forkStableConversationAtMessage(
    options: StableConversationForkOptions,
  ): Promise<WorkspaceForkResult>;
  /** Fork at an earlier message; refused unless the cut drops exactly the declared turns (row 1880). */
  forkSessionAtMessageGuarded(
    options: import("./methods/session-fork-drop-guard.js").ForkAtMessageGuardedOptions,
  ): Promise<WorkspaceForkResult & { droppedMessageIds: string[]; droppedTurnIds: string[] }>;
  /** The turns of the active transcript. */
  listSessionTurns(): Promise<import("./methods/session-fork-drop-guard.js").SessionTurnSummary[]>;
  createSelectionSideConversation(
    options: SelectionSideChatCreateOptions,
  ): Promise<WorkspaceForkResult>;
  forkConversationBeforeMessage(
    options: ConversationBeforeInputForkOptions,
  ): Promise<WorkspaceForkResult>;
  /**
   * conversation edit/retry of same-session branch cut primitive.
   *
   * The entrance was deliberately passed executeTurn command queue: Combined documents rewind The documentation will be done
   * commit gate Call it inside; if it is rear `/rewind`, current edit command They will wait for their release.
   */
  rewindConversationToMessage(options: {
    abortSignal?: AbortSignal;
    events: SessionEvent[];
    targetMessageId: MessageId;
    traceContext: TraceContext;
  }): Promise<ConversationRewindResult>;
  /**
   * Replaces the answer and/or thinking text of one finished assistant message and rebuilds the model
   * history from the transcript, so the next request carries the edit (specs/assistant-message-edit.md).
   */
  editAssistantMessage(options: {
    messageId: MessageId;
    text?: string;
    reasoning?: string;
    traceContext: TraceContext;
  }): Promise<import("./methods/assistant-message-edit.js").AssistantMessageEditResult>;
  previewWorkspaceFileRewind(options?: {
    abortSignal?: AbortSignal;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    targetMessageIds?: MessageId[];
    /** Also undo every stored active-branch message from this one on (an edited earlier prompt). */
    fromMessageId?: MessageId;
    targetTurnId?: TurnId;
    traceContext?: TraceContext;
  }): Promise<WorkspaceFileRewindPreview>;
  applyWorkspaceFileRewind(options?: {
    abortSignal?: AbortSignal;
    targetCheckpointId?: string;
    targetMessageId?: MessageId;
    targetMessageIds?: MessageId[];
    /** Also undo every stored active-branch message from this one on (an edited earlier prompt). */
    fromMessageId?: MessageId;
    targetTurnId?: TurnId;
    traceContext?: TraceContext;
    commitAfterApply?: () => Promise<void>;
  }): Promise<WorkspaceFileRewindApplyResult>;
  /** Checkpoint tree of this task (specs/checkpoints.md). */
  listCheckpointTree(options?: {
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
  }): Promise<CheckpointTreeResult>;
  /** Restore preview; `null` when the checkpoint id is unknown. */
  previewCheckpointRestore(options: {
    checkpointId: string;
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
  }): Promise<CheckpointRestorePreview | null>;
  /** Row 3408: file state at a checkpoint; `null` when the id is unknown or has no file state. */
  readCheckpointFileState(options: {
    checkpointId: string;
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
  }): Promise<CheckpointFileStateResult | null>;
  /** Re-plans and applies a restore or redo; never writes when the plan is blocked. */
  applyCheckpointRestore(options: {
    checkpointId: string;
    mode: CheckpointRestoreMode;
    externalEdits?: CheckpointExternalEditChoice;
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
  }): Promise<CheckpointRestoreApplyResult>;
  generateWorkspaceText(
    input: WorkspaceGenerateTextInput,
    options?: { abortSignal?: AbortSignal; traceContext?: TraceContext; onTextDelta?: (delta: string) => void },
  ): Promise<WorkspaceGenerateTextResult>;
  /** One typed decision with the task's model or the given one (specs/typed-decisions.md). */
  decide(
    request: import("../decision/decision.js").DecisionRequest,
    options?: { selection?: ModelSelection; abortSignal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<import("../decision/decision.js").DecisionResult>;
  /** Asks the person to release a workflow step's output; true only on their allow (specs/workflow-approval-gates.md). */
  requestHumanRelease(
    input: { step: string; summary: string },
    options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<boolean>;
  /** Classify content under a user-defined, versioned policy (specs/content-policy-classification.md). */
  classifyWithPolicy(
    policy: import("../decision/content-policy.js").ContentPolicy,
    content: import("../decision/content-policy.js").PolicyContent,
    options?: { selection?: ModelSelection; abortSignal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<import("../decision/content-policy.js").PolicyDecisionRecord>;
  testModelConnectivity(
    input: ModelConnectivityTestInput,
    options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
  ): Promise<void>;
  isProjectMemoryEnabled(): boolean;
  /** Lack of waiting most 60 the second; null Wait for the end of the extraction, not set up drain deadline. */
  drainMemoryExtractions(timeoutMs?: number | null): Promise<void>;
}
