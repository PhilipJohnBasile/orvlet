import type { MessageId, SessionId } from "./shared.js";

export const SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION =
  "target_completion_verification" as const;
export const SESSION_ENTRY_BASH_SHELL_SELECTION = "runtime/bash_shell_selection" as const;
export const SESSION_ENTRY_MODEL_SELECTION = "runtime/model_selection" as const;
export const SESSION_ENTRY_EXECUTION_STATE = "runtime/execution_state" as const;
/** MCP servers turned off for this task (specs/composer-controls.md). */
export const SESSION_ENTRY_TASK_MCP_SERVERS = "runtime/task_mcp_servers" as const;
/** The context limit the user set for this task (specs/composer-controls.md, row 2624). */
export const SESSION_ENTRY_CONTEXT_LIMIT = "runtime/context_limit" as const;
export const SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION =
  "runtime/user_input_auto_resolution" as const;
export const SESSION_ENTRY_WORKSPACE_CHECKPOINT = "runtime/workspace_checkpoint" as const;
export const SESSION_ENTRY_WORKSPACE_FILE_REWIND = "runtime/workspace_file_rewind" as const;
/** A content-policy decision record (specs/content-policy-classification.md, "Record"). */
export const SESSION_ENTRY_POLICY_DECISION = "runtime/policy_decision" as const;
/** Skill bodies loaded in this session, restored after a compaction (specs/skill-reattach-after-compaction.md). */
export const SESSION_ENTRY_LOADED_SKILLS = "runtime/loaded_skills" as const;

export const SESSION_ENTRY_TYPES = [
  SESSION_ENTRY_TARGET_COMPLETION_VERIFICATION,
  SESSION_ENTRY_BASH_SHELL_SELECTION,
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_ENTRY_EXECUTION_STATE,
  SESSION_ENTRY_TASK_MCP_SERVERS,
  SESSION_ENTRY_CONTEXT_LIMIT,
  SESSION_ENTRY_USER_INPUT_AUTO_RESOLUTION,
  SESSION_ENTRY_WORKSPACE_CHECKPOINT,
  SESSION_ENTRY_WORKSPACE_FILE_REWIND,
  SESSION_ENTRY_POLICY_DECISION,
  SESSION_ENTRY_LOADED_SKILLS,
] as const;

export type SessionEntryType = (typeof SESSION_ENTRY_TYPES)[number];

export interface SessionEntryInfo {
  id: string;
  sessionID: SessionId;
  type: SessionEntryType | string;
  // session entry Both carries users/Tools, also carrying session-local Set up a quick picture.
  // Configuration recovery or switching should only update the entry's own version; it must not overwrite the task activity time as "just now".
  touchSession?: boolean;
  time: {
    created: number;
    updated: number;
  };
  /**
   * The logic payload, Not equivalent to database JSON. runtime/model_selection Reading is public
   * ModelSelection (No choice to follow null); SQLite adapter Responsible modelSelection the packaging,
   * Old sheetfield only for one-time migration/Turn back, not exposed to ordinary consumers or copied to fork The child record.
   */
  data: unknown;
}

// ── session_input Accounting──
// to enter durable The life cycle: admitted (Accepted, ordered/to be injected)→ promoted (has been consumed
// transcript user message, Sustainable cooperation with news)/ cancelled (The user removes the group lists etc.)/
// discarded (session_resumed=Reboot without queue; user_cleared=heldQueue Delivery of air)/
// failed (It is accepted but cannot be started when it is running; retain the terminal and prohibit re-write when it is re-started discarded).
// id = input/command id (admission the time is there); promoted_message_id is nullable the external key —
// messageId in drain It was only created. startNow It must also pass first durable admission: Even though CLI in ACK after that,
// user message The Atomic promotion Before the collapse, the restore end can also clearly mark the input discarded.
export type SessionInputDelivery = "startNow" | "guide" | "queue";

export type SessionInputStatus = "admitted" | "promoted" | "cancelled" | "discarded" | "failed";

export interface SessionInputRecord {
  id: string;
  sessionID: SessionId;
  kind: string;
  delivery: SessionInputDelivery;
  payload: { text: string; [key: string]: unknown };
  admittedSequence: number;
  promotedSequence?: number;
  promotedMessageID?: MessageId;
  status: SessionInputStatus;
  statusReason?: string;
  time: { created: number; updated: number };
}
