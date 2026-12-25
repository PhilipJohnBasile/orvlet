// External agent native telemetry and rewind contracts (specs/external-agents.md, WS-2F).
// Types only.

export type ExternalAgentRollbackReasonCode =
  | "rewind_unsupported"
  | "checkpoint_not_found"
  | "turn_active"
  | "protocol_error";

/** Target boundary forwarded on "Edit from here" / conversation rewind. */
export interface ExternalAgentRollbackTarget {
  /** Number of kept messages remaining after the rewind cut. */
  keptMessageCount?: number;
  /** The Orvlet message ID at which the user requested rewind. */
  targetMessageId?: string;
  /** Provider-specific checkpoint or run identifier, when known. */
  checkpointId?: string;
}

export type ExternalAgentGoalEventKind = "goal_started" | "goal_updated" | "goal_completed";

export type ExternalAgentGoalStatus =
  | "active"
  | "in_progress"
  | "completed"
  | "failed"
  | "stopped";

/** Native goal-progress event projected from Antigravity ACP or OpenCode. */
export interface ExternalAgentGoalState {
  event: ExternalAgentGoalEventKind;
  goalId?: string;
  objective: string;
  status: ExternalAgentGoalStatus;
  rounds?: number;
  reason?: string;
}

export type ExternalAgentBackgroundJobKind = "shell" | "image";

export type ExternalAgentBackgroundJobStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

/** Background shell or image-generation job notification from an external agent. */
export interface ExternalAgentBackgroundJobState {
  jobId: string;
  kind: ExternalAgentBackgroundJobKind;
  status: ExternalAgentBackgroundJobStatus;
  title?: string;
  command?: string;
  exitCode?: number;
  outputPath?: string;
  previewPath?: string;
  model?: string;
  detail?: string;
}

export interface ExternalAgentUsageLimitWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt?: string;
  scope?: string;
}

/** Connected-server usage and rate-limit snapshot (never fabricated when unauthenticated/offline). */
export interface ExternalAgentUsageLimitsSnapshot {
  source: "opencode-server" | "external-agent";
  available: boolean;
  reason?: "unauthenticated" | "unsupported" | "probe_failed";
  checkedAt: string;
  windows: ExternalAgentUsageLimitWindow[];
  usageUrl?: string;
}
