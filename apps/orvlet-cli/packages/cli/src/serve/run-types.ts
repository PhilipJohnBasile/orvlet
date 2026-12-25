// Public shapes of runs and their events in the headless server API (specs/headless-server.md).
import type { AcpPermissionOption } from "./acp-session.js";

export type RunStatus = "starting" | "running" | "idle" | "closed" | "failed";

export type ServeEventType =
  | "status"
  | "user_message"
  | "agent_message_chunk"
  | "agent_thought_chunk"
  | "tool_call"
  | "tool_call_update"
  | "plan"
  | "approval_requested"
  | "approval_resolved"
  | "turn_end"
  | "setup_output"
  | "grant_issued"
  | "session_info"
  /** A message's lifecycle state (specs/sdk-host-control.md, row 1768). */
  | "message_state"
  /** The turn of a run began; names the messages it answers (row 1768). */
  | "turn_started"
  /** The stream could not replay everything after the requested sequence number (row 1824). */
  | "history_truncated"
  /** The run's state at the moment a client re-initialized its stream (row 1824). */
  | "run_state"
  | "error";

export const MESSAGE_STATES = ["queued", "started", "completed", "cancelled", "discarded", "refused"] as const;
export type MessageState = (typeof MESSAGE_STATES)[number];

export interface ServeEvent {
  seq: number;
  type: ServeEventType;
  at: string;
  data: Record<string, unknown>;
}

export interface PendingApprovalView {
  approvalId: string;
  toolCallId: string;
  title: string;
  kind?: string;
  rawInput?: unknown;
  options: AcpPermissionOption[];
  requestedAt: string;
}

export interface RunSummary {
  id: string;
  agentId: string;
  cwd: string;
  mode: string;
  environment?: string;
  status: RunStatus;
  sessionId?: string;
  owner: { deviceId: string; name: string };
  createdAt: string;
  updatedAt: string;
  queuedMessages: number;
  /** Ids of the messages waiting for a turn, in order (row 1768). */
  queuedMessageIds: string[];
  pendingApprovals: PendingApprovalView[];
  lastStopReason?: string;
  /** Why the last turn ended: a closed set (specs/sdk-host-control.md, row 1785). */
  lastTerminalReason?: string;
  error?: string;
}

export interface StartRunInput {
  agentId: string;
  prompt: string;
  cwd?: string;
  mode?: "build" | "edit" | "plan";
  environment?: string;
  sessionId?: string;
}
