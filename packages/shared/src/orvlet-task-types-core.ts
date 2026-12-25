/* oxlint-disable eslint(max-lines) -- re-home artifact: centralized migration of task project types, keeping the single-document contract side. */
// re-home migration artifact (to remove the old protocol trees).
// This document contains the old task types still consumed by the surviving projection, as follows: OrvletTaskMeta / OrvletProvider /
// OrvletStreamEvent / TraceId/InputId/QueryId / OrvletPersistedMessage(Part) / OrvletTaskSnapshot /
// OrvletPlanStep / OrvletPermissionRequest and their dependencies on closed packages (including the basic realtime transport types).
// orvlet-task-types.ts / task-realtime.ts: the old protocol remains compatible with the core types in this document.

import type { OrvletBackgroundTaskControlItem } from "./background-task-controls.js";
import type { AppControlWorkerWorkflow } from "./app-control-workflow.js";
import type { AppControlWorkerStartReceipt } from "./app-control-workers.js";
import type { ToolCallDisplay } from "./orvlet-protocol-v4/toolDisplay.js";
import type {
  OrvletContextUsageBreakdownItem,
  OrvletInteractionRequestOrigin,
  OrvletPermissionResponse,
  OrvletSessionActiveTurnKind,
} from "./orvlet-protocol-legacy-types.js";
import type { ErrorAttribution } from "./orvlet-protocol-v4/snapshot.js";

/**
 * Shared type definitions for Orvlet task/session projection
 *
 * Used by the trans renderer, host process, and Orvlet agent service.
 */

// ---- observable ----

/** Tracking ID for all links, used for logs and observability. */
export type TraceId = string;
/** ID for each user entry, used for stop/team/counter-end. */
export type InputId = string;
/** Semantic ID for each real user query, applied in the model request header for user-question-level observability. */
export type QueryId = string;
// ---- Orvlet Provider ----
/** Supported Orvlet agent providers. */
export type OrvletProvider = "orvlet";
export type OrvletAgentModelStateUpdateReason =
  | "session_initialized"
  | "model_changed"
  | "thought_level_changed";
export interface OrvletAgentModelStateOption {
  value: string;
  name: string;
}
export interface OrvletAgentModelStateUpdatePayload {
  version: 1;
  sessionId: string;
  reason: OrvletAgentModelStateUpdateReason;
  model: {
    currentValue: string;
  };
  thoughtLevel: {
    enabled: boolean;
    currentValue?: string;
    options: OrvletAgentModelStateOption[];
  };
  contextWindow: {
    tokens: number;
  };
}
/** External history migration. Currently only covers Claude Code; other sources will be expanded here over time. */
export type OrvletTaskMigrationSource = "claudeCode";
export type OrvletTaskGoalStatus = "active" | "paused" | "budget_limited" | "complete";
export type OrvletTaskTargetChangedAction =
  | "set"
  | "status_updated"
  | "cleared"
  | "usage_accounted"
  | "run_started"
  | "run_finished"
  | "summary_updated";
export type OrvletTaskTargetChangedSource = "command" | "tool" | "runtime";
export interface OrvletTaskGoal {
  sessionID: string;
  targetID: string;
  objective: string;
  summaryTitle: string | null;
  status: OrvletTaskGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  activeInputId?: string | null;
  activeRunStartedAtMs?: number | null;
  activeRunLastSeenAtMs?: number | null;
  time: {
    created: number;
    updated: number;
  };
}
export interface OrvletTaskGoalStats {
  /** Target number of seconds; taken from the agent's session_target or the project's history turn. */
  timeUsedSeconds: number;
  /** Target cumulative tokens; prefer goal accounting, and fall back to the agent's history turn if necessary. */
  tokensUsed: number;
  /** User defined goal token budget; for free time UI can be shown context window. */
  tokenBudget: number | null;
  /** current session The window is used token. */
  contextUsed: number;
  /** current session Capacity of the window. */
  contextWindow: number;
  /** goal Related History tool calls The number. */
  toolCallCount: number;
  /** has been triggered goal verifier The life cycle is different from the normal runtime turn or the number of users continued. */
  iterationCount: number;
}
export interface OrvletGoalVerification {
  nextAction?: string | null;
  passed: boolean;
  reason: string;
}
export type OrvletGoalVerificationTimelineStatus =
  | "started"
  | "completed"
  | "failed_closed"
  | "cancelled";
export interface OrvletGoalVerificationTimelineMeta {
  version: 1;
  kind: "synthetic";
  type: "goal_verification";
  display: "separator";
  targetId: string;
  verificationId: string;
  status: OrvletGoalVerificationTimelineStatus;
  verification?: OrvletGoalVerification;
  goalIteration?: number;
  /** verifier divider It is necessary to complete the output assistant message, Not moving in time. */
  anchorAssistantMessageId?: string;
  /** Assistance to Restore the same turn The limits of the language; the old history may be missing. */
  anchorTurnId?: string;
  startedAt?: number;
  updatedAt: number;
}
export interface OrvletTodoGroup {
  id: string;
  source: "goal_iteration" | "session";
  goalIteration?: number;
  targetId?: string;
  startedAt?: number;
  updatedAt?: number;
  todos: OrvletPlanStep[];
}
export interface OrvletTaskGoalChangedPatch {
  action: OrvletTaskTargetChangedAction;
  source: OrvletTaskTargetChangedSource;
  target: OrvletTaskGoal | null;
  previousTarget?: OrvletTaskGoal | null;
}
// ---- Orvlet task Models ----

export type OrvletTaskMode = "yolo" | "plan" | "edit" | "auto" | "autoEdit" | "build" | "turbo";

/** The source of the individual automatic input wheels is attributed. */
export type OrvletBackgroundTurnAttribution =
  | { automationId: string }
  | { automationId?: undefined };

/** current workspace The functioning time of the task */
export type OrvletTaskRuntimeStatus =
  | "idle"
  | "creating"
  | "notReady"
  | "restoring"
  | "ready"
  | "streaming"
  | "completed"
  | "failed";
/** Task status for the persistence, record last prompt The result */
/** `stopped`: the last turn was stopped by the user or an owner (phase completedInterrupted). */
export type OrvletTaskPersistStatus = "running" | "completed" | "error" | "stopped";
export interface OrvletTaskLastError {
  attribution?: ErrorAttribution;
  code?: string;
  message: string;
  traceId?: TraceId;
  taskId?: string;
}
/**
 * current prompt Supported type of attachment.
 * Picture of small documents agent image block; Local documents/The big picture priority localPath, let agent Read according to your own value.
 */
export interface OrvletPromptImageAttachment {
  kind: "image";
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  /** agent ImageContent They have been carried separately mimeType, It is only kept pure base64 The original. */
  dataBase64?: string;
  /** The desktop end is real local route; big images are no longer embedded in the protocol original text, by agent The side is processed according to the route. */
  localPath?: string;
}
export interface OrvletPromptFileAttachment {
  kind: "file";
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** the source of attachment; clipboard-text It is created by a long text layer, agent The processing should only be referred to in the provisional document. */
  sourceKind?: "clipboard-text";
  /** The old version/Compatibility with the road environment; new desktop GUI No longer sending ordinary documents base64. */
  dataBase64?: string;
  /** Little text returns when there is no local route; there is localPath The time by agent Read by yourself. */
  textContent?: string;
  localPath?: string;
}
export interface OrvletPromptAudioAttachment {
  kind: "audio";
  filename: string;
  mimeType: string;
  /** agent AudioContent They have been carried separately mimeType, It is only kept pure base64 The original. */
  dataBase64?: string;
  localPath?: string;
}
/** The video attachment: Web The small video dataBase64, The table priority localPath 0 of copy. */
export interface OrvletPromptVideoAttachment {
  kind: "video";
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  /** pure base64 The original; mimeType Carried by the field separately. */
  dataBase64?: string;
  /** The real local route; agent Learn the way and do the small school exam. */
  localPath?: string;
}
export interface OrvletPromptPdfAttachment {
  kind: "pdf";
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  dataBase64?: string;
  localPath?: string;
}
export type OrvletPromptAttachment =
  | OrvletPromptImageAttachment
  | OrvletPromptAudioAttachment
  | OrvletPromptVideoAttachment
  | OrvletPromptPdfAttachment
  | OrvletPromptFileAttachment;
// ---- Task by data ----

export type OrvletTaskInteractionAutoResolution =
  | {
      state: "hiddenGrace" | "visibleCountdown";
      startedAt: number;
      visibleAt: number;
      deadlineAt: number;
    }
  | {
      state: "snoozed";
      startedAt: number;
      snoozedAt: number;
    };

import type { BlockedDialogKind } from "./cli-and-ops/terminal-osc7577-and-notices.js";

export interface OrvletTaskPendingInteraction {
  interactionId: string;
  kind: "permission" | "userInput";
  /** sessions-index The lightweight tool identity is downloaded; the old summary remains compatible when it is missing. */
  toolName?: string;
  /** Row #3401: canonical semantic blocked dialog kind. */
  blockedKind?: BlockedDialogKind;
  autoResolution?: OrvletTaskInteractionAutoResolution;
}

export interface OrvletTaskMeta {
  /** UI taskId and Orvlet agent sessionId Stay consistent for list selection, log connections, and restore sessions. */
  taskId: string;
  /** session/Mission level observation traceId, Not to distinguish single user input */
  traceId: TraceId;
  /** Task title (user enters or removes from the first message) */
  title: string;
  /**
   * The user manually covered the task title.
   *
   * in operation agent It will continue to push automatic generating titles; UI You need to know that the current title is manual name,
   * can be updated status/target/updatedAt Avoid short-term manually removing the title.
   */
  titleOverridden?: boolean;
  /** Related workspace The absolute path */
  workspacePath: string;
  /**
   * Stable identity for a remote workspace (authority + canonicalPath).
   *
   * Using only workspacePath, when persistence is written in the same directory, "a remote host with different paths"
   * causes the task list, snapshots and logs to read each other's workspaceIdentity, breaking isolation.
   */
  workspaceIdentity?: string;
  /** app-owned workspace Category: Lack of project, Not involved workspaceKey. */
  workspacePurpose?: import("./workspacePurpose.js").WorkspacePurpose;
  createdAt: number;
  updatedAt: number;
  /** When the user last sent this task a message of their own; agent, scheduled and cross-task turns never move it (row 3180). */
  lastUserMessageAt?: number;
  mode: OrvletTaskMode;
  model?: string;
  /**
   * task Strength of reasoning.
   *
   * active task Internal change effort If only writing workspace settings.json,
   * the same workspace The other task It will be changed; if only changed session, The next round prompt And may be
   * workspace The default value is backward covered. here separately permanent task-local thoughtLevel, Return before sending session.
   */
  thoughtLevel?: string;
  /**
   * The epoch of the task's most recent confirmation and workspace baseline operation.
   *
   * If workspacePreferredModel alone decided whether to overwrite the current task's model,
   * they would collapse "a task's internal model shift with its supplier" globally by mistake, causing other tasks to be modified.
   * Record runtimeEpoch here to distinguish "the task keeps its own model" from "the runtime baseline needs to be shrunk after changes."
   */
  runtimeEpoch?: number;
  /**
   * The local Git branch the task last worked on, read by the Host that owns the workspace
   * (specs/session-search.md, "Search by branch"). Absent for a non-Git or remote workspace and for
   * a detached HEAD; an earlier value is kept then.
   */
  gitBranch?: string;
  /**
   * Pull requests the task created with `gh pr create`, read from its Bash tool results when the Host
   * syncs the task (specs/session-pull-request-links.md). Task search finds the task by one.
   */
  pullRequests?: import("./pull-request-reference.js").PullRequestLink[];
  /** Agent provider that created this task. Absence is read as the current provider, for old data. */
  provider?: OrvletProvider;
  /**
   * How the session was started (specs/composer-resume-session.md): `cli` for a terminal `orvlet`
   * process, `app` for the desktop/web Host. Absent on records written before the origin field was
   * stored; readers treat that as `app` (the conservative default).
   */
  origin?: "app" | "cli";
  /** Migration sources; ordinary new construction tasks are empty, used to identify Claude Code Original history of import. */
  migrationSource?: OrvletTaskMigrationSource;
  /**
   * cron Identity tag: that session which one belongs automation.
   *
   * cron Identity must be defined in shared OrvletTaskMeta Up, for the persistence layer, V4 UI and service agreement
   * Joint use, avoiding the fields that have been permanent but cannot be accessed by type contract.
   */
  cronAutomationId?: string;
  /**
   * Time-free task identity label: The session/Which image belongs to? off-peak The task.
   * and cronAutomationId Brother’s sign (not used again) cron Signed by; yeah id = when created
   * Pre-distributed sessionId, Signs are permanent from creation to running, for the use of moon icons and system assemblies.
   */
  offPeakTaskId?: string;
  /**
   * On a deleted task's index tombstone only: its history in the agent's session store has not been
   * confirmed deleted yet, so the Host retries (specs/task-history-deletion.md).
   */
  historyPurgePending?: boolean;
  /** fork Product Reserve Source taskId, of UI Localization of the title and follow-up. */
  forkedFromTaskId?: string;
  /** Parent task identity for nested sessions spawned by another agent turn. */
  parentTaskId?: string;
  /** Row 2566: the parent's workspace when it is another local folder; absent means this task's own workspace. */
  parentWorkspace?: { workspacePath: string; workspaceIdentity?: string };
  /** The user's order among the tasks that share a parent (specs/nested-sessions-hierarchy.md); lower first. */
  siblingOrder?: number;
  /** Durable replay receipt for the worker's first assignment through CommandInbox. */
  workerStartReceipt?: AppControlWorkerStartReceipt;
  /** User-confirmed gate state for app-control workers that opted into the review workflow. */
  workerWorkflow?: AppControlWorkerWorkflow;
  /** The task whose archive cascade archived this one (specs/nested-sessions-hierarchy.md). */
  archivedWithTaskId?: string;
  /** Unread task record last tag/It produces unread time, used to re-open the retaining blue point state. */
  unreadAt?: number;
  /**
   * Opaque revision of the task's read/unread receipt (ledger row 1840). Owned by the Local Host's task
   * index; clients send it back with a change to prove which receipt they saw.
   */
  readRevision?: string;
  /**
   * When the user marked the task completed (specs/task-quick-actions.md §3). Owned by the Local
   * Host task index; 0 means the index says "not completed", absent means the source does not know.
   */
  completedAt?: number;
  /** Task status for the persistence, record last prompt The result */
  status?: OrvletTaskPersistStatus;
  /** sessions-index Offered team head blocks interacting summary, for unopened backgrounds task rendering the side bar state. */
  pendingInteraction?: OrvletTaskPendingInteraction;
  /**
   * Row 3176 (specs/app-control-tools.md, "Task-control tools"): organizational tags set by the
   * user or an agent. Written only through the task service's `setTaskTags`; normalized (trimmed,
   * deduplicated case-insensitively) and bounded to twenty short tags. Empty is stored as absent.
   */
  tags?: string[];
  /**
   * The reason for the last failure can be shown.
   *
   * Remote control in real time task_error It may not be delivered; recovery can only be seen meta.status=error,
   * But not getting the wrong original text, the user will think the sending has not been triggered task meta Together to sustain.
   */
  lastError?: OrvletTaskLastError;
  /** Task-level file change summary, only for lists/Title display, real rollback still as fileChanges for the */
  changeSummary?: OrvletTaskChangeSummary;
  /** orvlet-cli /goal Session objectives; null It is clearly empty. */
  target?: OrvletTaskGoal | null;
  /** Provider brand label for session spin-up and badges (row 3305). */
  providerBrand?: string;
  /** Startup phase detail text during prewarming (row 3305). */
  startupPhase?: string;
  /** True when the parent turn is parked waiting on active subagents (row 3305). */
  parkedOnSubagents?: boolean;
  /** Number of active/running subagents when parked on subagents (row 3305). */
  activeSubagentCount?: number;
}
export interface OrvletTaskChangeSummary {
  /** The only number of documents involved throughout the task */
  fileCount: number;
  /** Added new numbers after the final document results are collected */
  added: number;
  /** Number of removal lines after the final file results are gathered */
  removed: number;
  /** Summary of the documents involved in the task */
  files: OrvletTaskChangedFileSummary[];
}
export interface OrvletTaskChangedFileSummary {
  path: string;
  added: number;
  removed: number;
  /** The total number of times that the file is written in the same task */
  writeCount: number;
  /** Last writing takes place in the first rounds, and then rollback buttons are directly re-used */
  lastTurnIndex: number;
}
// ---- Orvlet Configuration and Command Type ----

/** Orvlet configOptions of UI The project (from session/new Reply to Reply) */
export interface OrvletConfigOption {
  id: string;
  name: string;
  description?: string;
  /** mode | model | thought_level | customized */
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  /** type === "select" List of Options */
  options?: OrvletConfigSelectValue[];
}
export interface OrvletConfigSelectValue {
  value: string;
  name: string;
  description?: string;
  /** Value source: Original model list or session side injection item (for use) UI Weight and display control) */
  origin?: "native" | "injected";
  /** Suppliers of the Model Options/The group id, used provider -> model Group Selection */
  modelProviderId?: string;
  /** Suppliers of the Model Options/The group name */
  modelProviderName?: string;
  /** Lack of capacity indicates unknown, empty group indicates known no option reasoning The archive */
  modelThoughtLevels?: string[];
  /** The default of the model directory statement reasoning Archive does not represent user’s obvious choice */
  modelDefaultThoughtLevel?: string;
}
export interface OrvletSlashCommand {
  name: string;
  description: string;
  inputHint?: string;
  /** command source; old protocol may be empty, client should builtin compatible with treatment. */
  source?: "builtin" | "custom";
}
export interface OrvletTaskModeInfo {
  id: string;
  name: string;
  description?: string;
}
// ---- Orvlet The incident ( Host → Renderer) ----

export type TaskStreamMirrorableEvent = (
  | OrvletAgentMessageChunk
  | OrvletAgentThoughtChunk
  | OrvletToolCall
  | OrvletToolCallUpdate
  | OrvletPlan
  | OrvletPermissionRequest
  | OrvletTaskPermissionResponse
  | OrvletElicitationRequest
  | OrvletElicitationResponse
  | OrvletTaskComplete
  | OrvletTaskRunStarted
  | OrvletTaskWarning
  | OrvletTaskError
  | OrvletConfigOptionUpdate
  | OrvletAvailableCommandsUpdate
  | OrvletModeUpdate
  | OrvletSessionInfoUpdate
  | OrvletGoalVerificationUpdate
  | OrvletTaskTokenUsageDelta
  | OrvletTaskNetworkDebugStatus
  | OrvletUsageUpdate
  | OrvletBackgroundTaskControlItemsUpdate
) & { inputId?: InputId };
export type OrvletStreamEvent = (
  | TaskStreamMirrorableEvent
  | OrvletAgentModelStateUpdate
  | OrvletGoalIterationStarted
  | OrvletTurnSteerQueued
  | OrvletTurnSteerStatus
  | TaskStreamMirrorBatch
  | OrvletTaskSnapshotUpdated
) & { inputId?: InputId };
export type OrvletTurnSteerSource = "plan_approval_feedback" | "workflow_refine_feedback";
export type OrvletTurnSteerCommandKind = "sendText" | "sendGoalCommand" | "compact";
export interface OrvletTurnSteerQueued {
  type: "turn_steer_queued";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  queryId?: QueryId;
  pendingInputId: string;
  messageId?: string;
  commandKind?: OrvletTurnSteerCommandKind;
  source?: OrvletTurnSteerSource;
  targetTurnId?: string;
  content: string;
  raw?: unknown;
}
export interface OrvletTurnSteerStatus {
  type: "turn_steer_status";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  queryIds?: QueryId[];
  status: "drained" | "discarded" | "rejected";
  pendingInputIds?: string[];
  injectedMessageIds?: string[];
  targetTurnId?: string;
  reason?: string;
  raw?: unknown;
}
export interface OrvletAgentMessageChunk {
  type: "agent_message_chunk";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  /** The top toolCallId; null The Lord agent The original. */
  parentToolUseId?: string | null;
  /** agent messageId; Orvlet synthetic timeline News to do it upsert. */
  messageId?: string;
  content: string;
  orvletTimeline?: OrvletTimelineMeta;
}
export interface OrvletAgentThoughtChunk {
  type: "agent_thought_chunk";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  /** The top toolCallId; null The Lord agent Thought to. */
  parentToolUseId?: string | null;
  content: string;
}
export type OrvletTimelineStatus =
  | "started"
  | "retrying"
  | "skipped"
  | "completed"
  | "failed"
  | "interrupted";
export type OrvletTimelineTrigger = "manual" | "auto" | "reactive" | "partial" | "session_memory";
export type OrvletContextCompactionTimelinePhase =
  | "standalone_turn"
  | "pre_request"
  | "mid_turn"
  | "reactive";
export type OrvletTimelineMeta =
  | OrvletContextCompactionTimelineMeta
  | OrvletGoalVerificationTimelineMeta
  | OrvletSessionForkTimelineMeta;
export interface OrvletContextCompactionTimelineMeta {
  version: 1;
  kind: "synthetic";
  type: "context_compaction";
  operationId: string;
  status: OrvletTimelineStatus;
  trigger: OrvletTimelineTrigger;
  display: "separator";
  /**
   * `/compact` is applied locally first as an optimistic horizon, while the agent lifecycle event arrives later.
   * Using inputId moves both and avoids the same compaction first showing "compressed" and then adding a "compressing".
   */
  inputId?: InputId;
  /** After failure, the re-test needs to keep the user’s original input `/compact ...` The instructions. */
  command?: string;
  replace?: boolean;
  reason?: string;
  boundaryId?: string;
  summaryMessageId?: string;
  preCompactTokenCount?: number;
  postCompactTokenCount?: number;
  truePostCompactTokenCount?: number;
  attempt?: number;
  maxAttempts?: number;
  /** compact Stage for Difference mid_turn / pre_request The real boundaries are shrinking, avoiding UI and e2e Only according to the document. */
  phase?: OrvletContextCompactionTimelinePhase;
  startedAt?: number;
  endedAt?: number;
}
export interface OrvletSessionForkTimelineMeta {
  version: 1;
  kind: "synthetic";
  type: "session_fork";
  display: "separator";
  parentSessionId: string;
  targetMessageId: string;
  /** pure dialogue fork no workspace checkpoint; UI The story of the father is dependent targetMessageId. */
  targetCheckpointId?: string;
  restoredFileCount?: number;
}
export interface OrvletToolCall {
  type: "tool_call";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  toolId: string;
  /** The top toolCallId; null The Lord agent Directly launched tools. */
  parentToolUseId?: string | null;
  input: unknown;
  /** Orvlet Fixed tool name; new fields used to identify the tool and history kind Classification is dissolved. */
  toolName?: string;
  /** Compatible history classification; current Orvlet The flow is usually equal toolName. */
  kind: string;
  /** agent ToolCall.title, Describe the current tool movement human readable title */
  title: string;
  /** agent ToolCall The original payload, This is the case when the agreement field is */
  raw: unknown;
  /** Skill resolved metadata; Only used telemetry attribution. */
  skillMetadata?: {
    qualifiedName?: string;
    pluginId?: string;
    source?: "agents" | "orvlet" | "bundled" | "plugin" | "remote";
  };
}
export interface OrvletToolCallUpdate {
  type: "tool_call_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  toolId: string;
  /** The top toolCallId; null The Lord agent Directly launched tools. */
  parentToolUseId?: string | null;
  status: "pending" | "in_progress" | "completed" | "failed" | "denied" | "stopped";
  /**
   * agent ToolCallUpdate.title, option; if Agent No update of the title, this may be empty.
   */
  title?: string;
  /** Orvlet Fixed tool name; ToolCallResult Maybe only take toolId, The service layer will call cache supplement from the pre-order. */
  toolName?: string;
  /** Compatible history classification; current Orvlet The flow is usually equal toolName. */
  kind?: string;
  input?: unknown;
  content?: unknown;
  error?: string;
  /** agent ToolCallUpdate The original payload, This is the case when the agreement field is */
  raw: unknown;
  /** Skill resolved metadata; Only used telemetry attribution. */
  skillMetadata?: {
    qualifiedName?: string;
    pluginId?: string;
    source?: "agents" | "orvlet" | "bundled" | "plugin" | "remote";
  };
}
export interface OrvletPlan {
  type: "plan";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  steps: OrvletPlanStep[];
}
export interface OrvletPlanStep {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed";
}
export interface OrvletPermissionRequest {
  type: "permission_request";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  requestId: string;
  description: string;
  kind: string;
  title?: string;
  options: OrvletPermissionOption[];
  /** V4 permission Is permitted in Deny The user feedback is time. */
  freeText?: boolean;
  origin?: OrvletInteractionRequestOrigin;
  /** Row #3401: canonical semantic blocked dialog kind (`approval`, `credential`, `sandbox`, `network`, `policy`, `owner_prerequisite`, `question`). */
  blockedKind?: BlockedDialogKind;
  /**
   * Confirmation of the tool self-inquiry preview, reuse tool call row of display Projects (the same with the same border shape).
   * Lack of province = pure text ask (legacy v3 The link will clearly disconnect the field).
   */
  display?: ToolCallDisplay;
  /** agent RequestPermissionRequest.toolCall The original payload */
  raw: unknown;
  /**
   * Row 1967: the digest of the exact action this prompt describes. The panel renders it and echoes
   * it in its answer; the broker refuses an allow that carries another action's digest.
   */
  actionDigest?: string;
}
export interface OrvletTaskPermissionResponse {
  type: "permission_response";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  requestId: string;
  optionId: string;
  response: OrvletPermissionResponse;
}
export interface OrvletPermissionOption {
  optionId: string;
  kind: string;
  name: string;
  description?: string;
  response: OrvletPermissionResponse;
}
/** Orvlet Elicitation The request for the event, used AskUserQuestion Tools that need user interaction */
export interface OrvletElicitationRequest {
  type: "elicitation_request";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  requestId: string;
  message: string;
  header?: string;
  options: OrvletElicitationOption[];
  multiSelect?: boolean;
  /** AskUserQuestion Multiple structures; when there is UI using tab The form collects all the answers once. */
  questions?: OrvletElicitationQuestion[];
  /** remote Control the current title number of link synchronization for cross-end maintenance AskUserQuestion The progress. */
  currentQuestionIndex?: number;
  /** remote Control link synchronization of draft answers, key for answer_0 / answer_1. */
  answerDrafts?: Record<string, string[]>;
  origin?: OrvletInteractionRequestOrigin;
  /** Row #3401: canonical semantic blocked dialog kind (`question`, `credential`, `approval`, etc.). */
  blockedKind?: BlockedDialogKind;
  /** ElicitationSchema The original payload */
  schema?: unknown;
}
/** Orvlet Elicitation The individual problem */
export interface OrvletElicitationQuestion {
  question: string;
  header: string;
  options: OrvletElicitationOption[];
  multiSelect?: boolean;
}
/** Orvlet Elicitation Options */
export interface OrvletElicitationOption {
  value: string;
  label: string;
  description?: string;
  /**
   * Optional mockup or code snippet shown while the option is highlighted
   * (specs/app-ui-refresh-2026-10.md §10); single-select questions only.
   */
  preview?: string;
}
/** Orvlet Elicitation Response to Events */
export interface OrvletElicitationResponse {
  type: "elicitation_response";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  requestId: string;
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}
export interface OrvletTaskComplete {
  type: "task_complete";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  stopReason: string;
  usage?: OrvletUsage;
}
export interface OrvletTaskRunStarted {
  type: "task_run_started";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  turnId?: string;
  startedAt: number;
}
export interface OrvletGoalIterationStarted {
  type: "goal_iteration_started";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  turnId?: string;
  targetId?: string;
  startedAt: number;
}
export interface OrvletTaskError {
  type: "task_error";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  error: string;
  code?: string;
  detail?: string;
  attribution?: ErrorAttribution;
}
export interface OrvletTaskWarning {
  type: "task_warning";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  warning: string;
  code?: string;
  detail?: string;
}
export interface OrvletUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** The reasoning/Thinking about consumption token Number; matching agent `thoughtTokens`. */
  reasoningTokens?: number;
  /** The one that hit the cache input token Number of */
  cachedInputTokens?: number;
  /** Written in Cache input token Number of */
  cachedWriteInputTokens?: number;
}
export interface OrvletContextCacheUsage {
  /** Provider The last entry of the report token The number. */
  inputTokens: number;
  /** Provider The last recorded headquarters token The number. */
  cacheReadTokens: number;
  /** Provider The last reported main wheel cache write token The number. */
  cacheWriteTokens: number;
  /** The last wheel provider usage cache hits; unknown null. */
  latestHitRate?: number | null;
  /** Participating in the cumulative average number of main wheels requests. */
  hitRateRequestCount?: number;
  /** Participating in the cumulative average input token The total. */
  totalInputTokens?: number;
  /** Participating in the cumulative average cache read token The total. */
  totalCacheReadTokens?: number;
  /** Participating in the cumulative average cache write token The total. */
  totalCacheWriteTokens?: number;
  /** Agent Returning after unification app The main wheel cumulative cache average life rate; unknown time null. */
  hitRate: number | null;
}
/** Agent Every model request is submitted after completion task The cumulative token The increase. */
export interface OrvletTaskTokenUsageDelta {
  type: "task_token_usage_delta";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  queryId?: QueryId;
  /** Stable to heavy key, usually from Orvlet Protocol eventId. */
  eventKey: string;
  eventId?: string;
  querySource?: string;
  usage: OrvletUsage;
}
export type OrvletTaskNetworkDebugStatusType =
  | "model_request_started"
  | "model_request_completed"
  | "model_request_failed"
  | "model_retry_scheduled"
  | "model_stream_stalled";
/** Agent Models of network state debugging events; only carrying meth information and de-allergy header, Not carrying response body/data. */
export interface OrvletTaskNetworkDebugStatus {
  type: "task_network_debug_status";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  queryId?: QueryId;
  eventKey: string;
  eventId?: string;
  statusType: OrvletTaskNetworkDebugStatusType;
  requestId?: string;
  providerId?: string;
  modelId?: string;
  providerKind?: string;
  transport?: string;
  baseURL?: string;
  querySource?: string;
  attempt?: number;
  maxAttempts?: number;
  nextAttempt?: number;
  retryable?: boolean;
  statusCode?: number;
  durationMs?: number;
  delayMs?: number;
  idleMs?: number;
  timeoutMs?: number;
  reason?: string;
  message?: string;
  timestamp?: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestHeaderCount: number;
  responseHeaderCount: number;
}
// ---- New type of incident ----

/** Agent Initially promoting configuration changes (such as rate limit Models and Models (models and models) */
export interface OrvletConfigOptionUpdate {
  type: "config_option_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  configOptions: OrvletConfigOption[];
}
/** Orvlet agent only: synchronizes the thought-level options and the context window after a model change. */
export interface OrvletAgentModelStateUpdate extends OrvletAgentModelStateUpdatePayload {
  type: "agent_model_state_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
}
/** Agent Drop Available slash commands List of */
export interface OrvletAvailableCommandsUpdate {
  type: "available_commands_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  commands: OrvletSlashCommand[];
  /** The external agent binding that announced the list; absent for Orvlet's own catalog (row 3096). */
  agentId?: string;
  agentTitle?: string;
  /** Binding generation; a client must ignore an event older than its current binding. */
  bindingGeneration?: number;
}
/** Agent Change of the mode (such as architect Automatic Cut code) */
export interface OrvletModeUpdate {
  type: "mode_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  currentModeId: string;
  availableModes: OrvletTaskModeInfo[];
}
/** Transient state during API retry attempts; UI only, not persisted to disk.
 * attempt is 1-based index of the currently running retry attempt.
 */
export interface OrvletApiRetryStatus {
  kind: "api_retry";
  attempt: number;
  maxRetries: number;
  retryDelayMs: number;
  errorStatus: number | null;
  error: string;
}
/** Agent Send meta-up information such as session headers */
export interface OrvletSessionInfoUpdate {
  type: "session_info_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  title?: string | null;
  /**
   * Optional API Repeat the status pattern.
   *
   * `undefined` Say this time session_info_update Not touching this field;
   * `null` Represent the clear and clear state of re-test;
   * The object enters/Updated in re-examination.
   */
  apiRetry?: OrvletApiRetryStatus | null;
  /**
   * orvlet-cli through compatibility session_info_update._meta.orvlet.target projected /goal The status pattern.
   * `undefined` This time no target the change;`target: null` expressing the empty.
   */
  target?: OrvletTaskGoalChangedPatch;
}
export interface OrvletGoalVerificationUpdate {
  type: "goal_verification_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  verification: OrvletGoalVerification;
}
/** Agent Improve the use of the real-time window */
export interface OrvletUsageUpdate {
  type: "usage_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  /** The total size of the window ( token Number of */
  size: number;
  /** currently used token Number of */
  used: number;
  /** The cumulative cost */
  cost?: { amount: number; currency: string } | null;
  /** The current wheel provider usage exposed cache information. */
  cache?: OrvletContextCacheUsage;
  /** Agent The source estimates the amount of letters, used for UI Showing proportions, not performing token The book. */
  breakdown?: OrvletContextUsageBreakdownItem[];
}
/** Agent runtime Submitted background task control items; only indicate the current host Memory, not written session The document. */
export interface OrvletBackgroundTaskControlItemsUpdate {
  type: "background_bash_jobs_update";
  taskId: string;
  traceId: TraceId;
  inputId?: InputId;
  jobs: OrvletBackgroundTaskControlItem[];
}
/** The remaining data flush after notification UI Remove the quick picture to make sure the delayed flow data can be rendered */
export interface OrvletTaskSnapshotUpdated {
  type: "task_snapshot_updated";
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  taskId: string;
  traceId: TraceId;
  reason?: TaskRealtimeReason;
  eventId?: string;
  runId?: string;
  streamWatermark?: TaskStreamWatermark;
}
export type OrvletTaskClientMode = "desktop-continuous" | "web-remote-replayable";
export type OrvletTaskRuntimeCommandStatus = "accepted" | "running" | "failed";
export interface OrvletTaskRuntimeCommandBase {
  commandId: string;
  taskId: string;
  traceId: TraceId;
  queryId?: QueryId;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  status: OrvletTaskRuntimeCommandStatus;
  createdAt: number;
  updatedAt: number;
  clientId?: string;
  clientLabel?: string;
  error?: string;
}
export interface OrvletTaskSendPromptCommand extends OrvletTaskRuntimeCommandBase {
  type: "send_prompt";
  content: string;
  attachments?: OrvletPromptAttachment[];
  /** Delivered in time host command must be retained automation Avoid the group, avoid the group drain Re-explained after CronCreate. */
  automationId?: string;
}
export type OrvletTaskRuntimeCommand = OrvletTaskSendPromptCommand;
export interface TaskStreamMirrorBatch {
  type: "task_stream_mirror_batch";
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceKey: string;
  taskId: string;
  traceId: TraceId;
  runId: string;
  ownerClientId?: string;
  ownerDeviceLabel?: string;
  batchSeq: number;
  fromSeq: number;
  toSeq: number;
  ops: TaskStreamMirrorOp[];
  terminal: boolean;
}
// ---- Persistence Format ----

export interface OrvletSessionFile {
  meta: OrvletTaskMeta;
  messages: OrvletPersistedMessage[];
  /** File change records, stored by rounds */
  fileChanges?: OrvletPersistedFileChange[];
  /** Git checkpoint Data stored on a rotating basis, only used for the cancellation of arrangements */
  turnCheckpoints?: OrvletPersistedTurnCheckpoint[];
}
export interface OrvletSessionRuntimeSnapshot {
  pendingPermissions?: OrvletPermissionRequest[];
  pendingElicitations?: OrvletElicitationRequest[];
  /** current session of active turn Types of use; UI Difference between ordinary streaming and compact The maintenance. */
  activeTurnKind?: OrvletSessionActiveTurnKind;
  /** Agent API Network re-test is a functional tip, only with snapshot Recover, not to write session JSON. */
  apiRetry?: OrvletApiRetryStatus | null;
  /** Orvlet Protocol projection The window is used to restore the old task UI The lower right corner context meter. */
  contextUsage?: {
    used: number;
    size: number;
    cost?: { amount: number; currency: string } | null;
    cache?: OrvletContextCacheUsage;
    breakdown?: OrvletContextUsageBreakdownItem[];
  };
  streamWatermark?: TaskStreamWatermark;
  pendingCommands?: OrvletTaskRuntimeCommand[];
  /**
   * from agent session store The permanent todo Recovery of the shooting.
   * UI Only consume it to recover todo Not to write the field back to the old session JSON.
   */
  plan?: OrvletPlanStep[] | null;
  /**
   * The objective of the project; from agent DB / message tool parts Temporary calculations, not written task-index.
   */
  goalStats?: OrvletTaskGoalStats | null;
  goalVerifications?: OrvletGoalVerification[] | null;
  goalVerificationTimeline?: OrvletGoalVerificationTimelineMeta[] | null;
  /**
   * session History TodoWrite The projected group todo; To recover the show, not to do it todo Authority is stored.
   */
  todoGroups?: OrvletTodoGroup[] | null;
  /** Compatible fields: carrying host/runtime Functioning background task control, can be snapshot Restore, but do not persists session JSON. */
  backgroundBashJobs?: OrvletBackgroundTaskControlItem[];
}
export interface OrvletTaskSnapshotHistory {
  /** Reacting history window has deleted the earlier message; only by getTaskSnapshot Back, not to write session JSON. */
  truncatedBefore: boolean;
  /** The total number of messages that can be viewed before cutting UI To determine whether it can be completed earlier in history. */
  totalMessages: number;
}
export type OrvletTaskSnapshot = OrvletSessionFile & {
  /** Non-persistence running state, by getTaskSnapshot Returns, forbidden to write session JSON. */
  runtime?: OrvletSessionRuntimeSnapshot;
  /** Non-stable history window metadata, describing only this time snapshot React to the back window. */
  history?: OrvletTaskSnapshotHistory;
  /** Agent/app Visible command list for communication returns; for recovery `/` Not to write, not to write session JSON. */
  slashCommands?: OrvletSlashCommand[];
  /** from session settings projected UI Configuration; only with snapshot Back, not to write session JSON. */
  configOptions?: OrvletConfigOption[];
};
export type OrvletTurnFileState = "applied" | "reverted";
/** Turn file changes for the persistence */
export interface OrvletPersistedFileChange {
  turnIndex: number;
  snapshots: OrvletPersistedFileSnapshot[];
  /** The current file change is still applied workspace on */
  fileState?: OrvletTurnFileState;
}
/** Turn file for the persistence checkpoint Former Information */
export interface OrvletPersistedTurnCheckpoint {
  turnIndex: number;
  /** Document status before the start of the round checkpoint */
  baseFileCheckpointId: string;
  /** Document status after the round checkpoint; Untold is permitted */
  resultFileCheckpointId?: string;
}
/** File snapshot for the persistence */
export interface OrvletPersistedFileSnapshot {
  path: string;
  beforeContent: string | null;
  afterContent: string;
  writeCount: number;
  /** Only for responsive instant images: The file instant text has been cut off by the first screen budget, can be click on ref Take the full content. */
  contentRefs?: OrvletTaskSnapshotFileContentRef[];
}
/** Persistence parts Elements and records content / thought / tool-call The wrong order.
 *  Recovering history with it UI on the side parts Groups, to avoid all the texts to the top, the tool call lines to the bottom. */
export type OrvletPersistedMessagePart =
  | { type: "content"; content: string }
  | { type: "thought"; content: string }
  | { type: "tool-call"; toolIndex: number };
export type OrvletAssistantMessageFeedback = "like" | "dislike";
export type OrvletAssistantCheckpointState = "partial";
export type OrvletAssistantCheckpointReason = "tool_completed" | "part_boundary" | "periodic";
export interface OrvletPersistedMessage {
  /** The original side of the agreement messageId; To provide real-time information and snapshot After the recovery timeline divider Keep the same identity. */
  id?: string;
  /** Projects of fusion assistant The original preserved messageId Collections, to use timeline anchor It is still possible to be unified. */
  mergedMessageIds?: string[];
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  /** assistant It belongs to legacy goal It is used; only for use UI History of the region, not involved verifier round of judgment. */
  goalIteration?: number;
  /** The model attributed when sending the message; the history of the old data when missing from the reading side to the back to the task.meta.model. */
  model?: string;
  /** Number of text characters; estimate token The time united according to the constant amount of distribution can be repaired, and the subsequent change of the radius can be re-calculated. */
  characterCount?: number;
  /** assistant The historical zone ends up in time; it only ends after this round, and it is avoided when the history is recovered timestamp Reacting causes long-term errors */
  durationMs?: number;
  /** assistant whether the user initially stops or unusual interruptions ends; to be used to disrupt latest Increased response area. */
  interrupted?: boolean;
  /** The User assistant Local feedback; only used Orvlet Showing/Statistics, not injected Agent The above. */
  feedback?: OrvletAssistantMessageFeedback;
  attachments?: OrvletPromptAttachment[];
  tools?: OrvletPersistedToolCall[];
  thought?: string;
  /** The message’s different parts are in the error order to be used for history recovery content and tool-call The original order */
  parts?: OrvletPersistedMessagePart[];
  /** assistant Images in operation; used to collapse/Restart to the last time parts The boundary does not mean that this round is naturally completed. */
  checkpointState?: OrvletAssistantCheckpointState;
  checkpointReason?: OrvletAssistantCheckpointReason;
  checkpointUpdatedAt?: number;
  /** The conversation rounds that belong to the message, used to connect per-turn Summary of document changes and rollbacks */
  turnIndex?: number;
  /** Only for responsive shortcuts: indicate that the big field has been cut off by the front screen budget, can be click on ref Take the full text. */
  bodyRefs?: OrvletTaskSnapshotBodyRef[];
  /** Only for responsive images: tools Cutting information when cut by string numbers can be used to fill out more tool calls. */
  toolSlice?: OrvletTaskSnapshotToolSlice;
  /** synthetic divider The data ( context_compaction / session_fork), by snapshot Recovery is used UI rendering the separation. */
  syntheticTimeline?: OrvletTimelineMeta;
}
export type OrvletTaskSnapshotBodyField = "content" | "thought";
export interface OrvletTaskSnapshotBodyRef {
  field: OrvletTaskSnapshotBodyField;
  refId: string;
  hash: string;
  fullBytes: number;
  previewBytes: number;
}
export type OrvletTaskSnapshotToolField = "input" | "output" | "raw";
export type OrvletTaskSnapshotFileContentField = "beforeContent" | "afterContent";
export interface OrvletTaskSnapshotToolFieldRef {
  field: OrvletTaskSnapshotToolField;
  refId: string;
  hash: string;
  fullBytes: number;
  previewBytes: number;
}
export interface OrvletTaskSnapshotFileContentRef {
  field: OrvletTaskSnapshotFileContentField;
  refId: string;
  hash: string;
  fullBytes: number;
  previewBytes: number;
}
export interface OrvletTaskSnapshotToolSlice {
  persistedMessageIndex: number;
  totalTools: number;
  startToolIndex: number;
  endToolIndexExclusive: number;
}
export interface OrvletPersistedToolCall {
  /** Orvlet Fixed tool name; the old quick picture may have been title Fall here, reading side needs to be compatible. */
  toolName?: string;
  title?: string;
  kind?: string;
  status?: "completed" | "failed" | "denied" | "stopped";
  input: unknown;
  output?: unknown;
  error?: string;
  raw?: unknown;
  /** Only for responsive image: indicates the tool big field has been cut off by the front screen budget, can be click on ref Take the full content. */
  snapshotRefs?: OrvletTaskSnapshotToolFieldRef[];
}
export type TaskRealtimeReason =
  | "task_created"
  | "user_message_saved"
  | "assistant_message_saved"
  | "task_status_changed"
  | "task_meta_changed"
  // Cut model this type of pure configuration changes past mixed task_meta_changed by radio, UI cannot be distinguished
  // "Related to meta The change ( rename/unread)"and"Configuration changes that are not related to the list",
  // This causes every cut model to trigger the overall situation membership to regain + A whole update, one alone reason Make the strategic level accurate.
  | "task_model_changed"
  // Title Updated (the first message written) title / automatic title generated after receipt) is equally unrelated to attribute and high frequency,
  // mixed task_meta_changed I will send it every time/All the enthusiasm triggers the whole membership to regain.
  | "task_title_changed"
  | "task_pinned"
  | "task_unpinned"
  | "task_archived"
  | "task_unarchived"
  | "task_deleted"
  | "stream_mirror_gap"
  | "stream_mirror_owner_lost";
export interface TaskStreamMirrorUserMessageOp {
  kind: "user_message";
  messageId: string;
  content: string;
  attachments?: OrvletPromptAttachment[];
  timestamp: number;
}
export interface TaskStreamMirrorStreamEventOp {
  kind: "stream_event";
  event: TaskStreamMirrorableEvent;
}
export type TaskStreamMirrorOp =
  | (TaskStreamMirrorUserMessageOp & { seq: number })
  | (TaskStreamMirrorStreamEventOp & { seq: number });
export interface TaskStreamWatermark {
  runId: string;
  opSeq: number;
}
