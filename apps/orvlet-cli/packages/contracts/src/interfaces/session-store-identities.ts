import type { MessageId, PartId, TurnId } from "./shared.js";
import type { SessionGoal } from "../tools/target.js";

export const SESSION_TASK_TYPES = [
  "interactive",
  "fork",
  "selection_side_chat",
  "workflow_parent",
  "workflow_child",
  "subagent_child",
  "nested_workflow_child",
] as const;
export type SessionTaskType = (typeof SESSION_TASK_TYPES)[number];

export const SESSION_TITLE_SOURCES = ["default", "first_input", "generated", "custom"] as const;
export type SessionTitleSource = (typeof SESSION_TITLE_SOURCES)[number];

export const MESSAGE_VISIBILITIES = ["user-visible", "model-only"] as const;
export type MessageVisibility = (typeof MESSAGE_VISIBILITIES)[number];

export const SYNTHETIC_USER_MESSAGE_SOURCES = [
  "background_task",
  "fork",
  "goal_state_change",
  "goal-continuation",
  "plugin_reference",
  // Output of `!command`, `@url`, `@diff`, `@git:` and resource mentions (specs/composer-context-references.md).
  "composer_context",
  "rewind",
  "selection_side_chat",
  "subagent",
  "subagent_message",
  "todo_reminder",
  // The source of the message that directly started the session, saved during the workflow by the user.
  // Although it is synthetic (the GUI paints the start card from metadata instead of displaying the text), literally it is the user's real action:
  // origin=real_user, kind=user_prompt, unlike the rest of the "run-time injected alerts" sources.
  "workflow_launch",
  "shared_context",
  // The hidden carrier of Resume after an interrupted turn (specs/interrupted-turns.md).
  "interruption_resume",
] as const;
export type SyntheticUserMessageSource = (typeof SYNTHETIC_USER_MESSAGE_SOURCES)[number];

export type MessageSemanticsOrigin =
  | "real_user"
  | "agent_runtime"
  | "system"
  | "migration"
  | "import";

export type MessageSemanticsKind =
  | "user_prompt"
  | "slash_command"
  | "system_reminder"
  | "background_notification"
  | "subagent_notification"
  | "todo_reminder"
  | "rewind_notice"
  | "fork_notice"
  | "timeline_event"
  | "compact_summary"
  | "shared_context"
  | "assistant_response";

export interface MessageSemantics {
  origin: MessageSemanticsOrigin;
  kind: MessageSemanticsKind;
  source?: string;
  commandName?: string;
  uiVisibility: "visible" | "hidden" | "debug";
  providerVisibility: "visible" | "hidden";
  transcriptVisibility: "visible" | "hidden";
}

// v4 wording (userInput.origin).
// and MessageSemanticsOrigin coexist without replacing one another: semantics.origin is the legacy read side,
// anchor.origin is the basis for deriving the new agreement row; the old value is mapped read-only.
export const MESSAGE_ANCHOR_ORIGINS = [
  "realUser",
  "backgroundResult",
  "goalContinuation",
  "mailbox",
  "synthetic",
] as const;
export type MessageAnchorOrigin = (typeof MESSAGE_ANCHOR_ORIGINS)[number];

/**
 * Stable fork of the goal's fork point. undefined shows only old data; new data must be explicitly written as none
 * or a complete snapshot, to avoid reading the parent's current goal in a historical state at fork time.
 */
export type StableForkGoalBoundaryMetadata =
  | { kind: "none" }
  | {
      kind: "snapshot";
      target: SessionGoal;
      verificationEntryIds: string[];
    };

/**
 * v4 transcript fields: all optional,
 * an additive evolution of the message JSON blob; historical data stays empty and read-side tolerance decreases.
 * sourceCommandId is the command's idempotent key in the transcript,
 * written by the v4 command inbox after the line (link).
 */
/** Exact immutable scratchpad reference; absent metadata denotes unrecorded legacy history. */
export interface PipelineScratchpadCheckpointMetadata {
  version: 1;
  ownerSessionId: string;
  snapshotId: string | null;
  revision: number;
}

export interface MessageProjectionAnchor {
  turnId?: TurnId;
  origin?: MessageAnchorOrigin;
  sourceCommandId?: string;
  /** Final assistant reinforcement of the current query in the round's history, for accurate recovery during cold hydration. */
  historyRoundCount?: number;
  /** Fixed boundaries of the new data stable fork; historical messages are missing, added without discrepancy by the sole resolver's inertia. */
  productTurnId?: string;
  orderedMessageIds?: MessageId[];
  boundaryMessageId?: MessageId;
  goalBoundary?: StableForkGoalBoundaryMetadata;
  pipelineScratchpadBoundary?: PipelineScratchpadCheckpointMetadata;
}

export interface FileDiff {
  path: string;
  additions: number;
  deletions: number;
  oldPath?: string;
  newPath?: string;
}

export interface SessionRevert {
  messageID: MessageId;
  partID?: PartId;
  snapshot?: string;
  diff?: string;
  kind?: "conversation_rewind";
  scope?: "conversation" | "workspace" | "both";
  targetMessageID?: MessageId;
  createdMessageID?: MessageId;
  keptMessageIDs?: MessageId[];
  /**
   * append-only conversation branch of cut Tour: This time rewind The last permanent message before submission.
   * active branch = keptMessageIDs + The new news is added after the old createdMessageID Only for compatibility.
   */
  branchCutAfterMessageID?: MessageId;
  /** Every time destructive conversation rewind Single-setting increase, used to isolate the outcome of the old branch. */
  branchGeneration?: number;
}
