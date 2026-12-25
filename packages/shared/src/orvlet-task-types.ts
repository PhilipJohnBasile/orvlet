// ── Compatibility with the Old Agreement (Transitional Period)──────────────────────────────
// The remaining 29 The Export: workspace Preheating/workspace The incident, turn steer The result, session binding/import,
// trace/input/query id Factory functions, OrvletError, OrvletTaskCreateResult and wait.
// The consumer: services The old ( orvletAgentService/orvletTaskServiceAdapter/orvletTaskService),
// Types previously stored by the UI (OrvletTaskMeta/OrvletStreamEvent/OrvletTaskSnapshot, etc.)
// Moved to orvlet-task-types-core.ts (this file and the old task service share a lifecycle).
import { createUuid } from "./uuid.js";
import type {
  TaskRealtimeReason,
  TraceId,
  InputId,
  QueryId,
  OrvletTaskGoal,
  OrvletProvider,
  OrvletConfigOption,
  OrvletSlashCommand,
  OrvletTaskMeta,
  OrvletTaskRuntimeCommand,
  OrvletTaskRuntimeCommandStatus,
  OrvletTaskSnapshotBodyField,
  OrvletTaskSnapshotToolField,
  OrvletTaskSnapshotFileContentField,
  OrvletPersistedToolCall,
} from "./orvlet-task-types-core.js";

/** Generated traceId; keeps the old function name for backward compatibility, and the format matches the agent's UUID trace. */
export function generateTraceId(_taskId: string): TraceId {
  return createUuid();
}

/** Creates an Orvlet session-level observation traceId; later prompts only inherit it and do not recreate it. */
export function createSessionTraceId(): TraceId {
  return createUuid();
}

export function createInputId(): InputId {
  return createUuid();
}

export function createQueryId(): QueryId {
  return createUuid();
}

/** Sessions created by cron-triggered tasks are assigned the system group fixed id by default. */
export const CRON_DEFAULT_GROUP_ID = "orvlet-default-group-cron";

/** Sessions sent by free-time tasks are assigned the system group fixed id by default (the same group cron uses). */
export const OFF_PEAK_DEFAULT_GROUP_ID = "orvlet-default-group-off-peak";

type CronTaskIdentity = Pick<OrvletTaskMeta, "cronAutomationId"> & {
  automationId?: string;
};

/** Determines whether a task/session was triggered by a scheduled task. */
export function isCronTask(task: CronTaskIdentity): boolean {
  // Persistent task meta uses cronAutomationId, but the field name in the operation/legacy link is automationId.
  // On first view, the UI allows newly created or newly recovered scheduled tasks to temporarily have no icon.
  return Boolean(task.cronAutomationId || task.automationId);
}

/** Determines whether a task/image line is part of a free-time task (based only on the persistent meta and mark; the UI does not re-check the off-peak store). */
export function isOffPeakTask(task: Pick<OrvletTaskMeta, "offPeakTaskId">): boolean {
  return Boolean(task.offPeakTaskId);
}

// ---- Orvlet Provider ----
export type OrvletTaskTarget = OrvletTaskGoal;
// ---- Orvlet task Models ----
// ---- Orvlet Operating time ----

/** workspace grade Orvlet The initial state */
export type OrvletWorkspaceInitStatus = "idle" | "initializing" | "ready" | "failed";

/** Preheating workspace Return of time */
export interface OrvletWorkspacePrepareResult {
  workspacePath: string;
  preparedSessionId: string;
  version?: string;
  provider: OrvletProvider;
  /** session/new Return to the beginning configOptions, Pre-heating phase is pushed UI Make users choose the model in advance */
  configOptions?: OrvletConfigOption[];
  /** Preheating session It has been broadcast slash commands, The draft can also be directed to display */
  slashCommands?: OrvletSlashCommand[];
}

// ---- Task by data ----

/** createTask ; supplements the provisional initialization data required for the first screen rendering in addition to the persistence meta-information. */
export interface OrvletTaskCreateResult extends OrvletTaskMeta {
  /** createTask The first one you can get slash commands, avoid UI Remove the initialization command before the subscription is created. */
  initialSlashCommands?: OrvletSlashCommand[];
}

/** The external origin session The source of import provider; and agent runtime of OrvletProvider Unfortunately, at present only Claude Code. */
export type OrvletImportSessionSourceProvider = "claude";

/** The external origin session The import candidate. */
export interface OrvletImportableSessionCandidate {
  provider: OrvletImportSessionSourceProvider;
  sessionId: string;
  workspacePath: string;
  sourcePath: string;
  updatedAt: number;
  createdAt?: number;
  previewTitle?: string;
}

export interface OrvletImportedSessionResultItem {
  provider: OrvletImportSessionSourceProvider;
  sessionId: string;
  taskId: string;
  workspacePath: string;
}

export interface OrvletImportedSessionSkippedItem {
  provider: OrvletImportSessionSourceProvider;
  sessionId: string;
  reason: string;
  workspacePath?: string;
}

export interface OrvletImportSessionsResult {
  imported: OrvletImportedSessionResultItem[];
  skipped: OrvletImportedSessionSkippedItem[];
  failed: OrvletImportedSessionSkippedItem[];
}

// ---- Orvlet Configuration and Command Type ----
// ---- Orvlet The incident ( Host → Renderer) ----
// ---- New type of incident ----

export interface OrvletEnqueueTaskCommandResult {
  accepted: true;
  command: OrvletTaskRuntimeCommand;
}

export interface OrvletCancelTaskCommandResult {
  canceled: boolean;
  commandId: string;
  status?: OrvletTaskRuntimeCommandStatus;
  reason?: "not_found" | "already_running";
}

// ---- Workspace Pre-heating phase (pre-heating stage) task Notifications before creation) ----

/**
 * Workspace The level of the event, used in task Before creation Orvlet Agent The outbreak is pushed
 * Notification (as slash commands, configOptions)Transmitted in real time UI.
 *
 * and OrvletStreamEvent The Difference: OrvletStreamEvent Connected to specific taskId,
 * OrvletWorkspaceEvent Connected to workspacePath, covered task the gap before creation.
 */
export type OrvletWorkspaceEvent =
  | OrvletWorkspaceSlashCommandsUpdate
  | OrvletWorkspaceConfigOptionsUpdate
  | OrvletWorkspaceTaskListChanged
  | OrvletWorkspaceSessionMessageSendRequested
  | { type: "workspace_task_inbox_changed"; workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string; taskId: string }
  | OrvletWorkspaceTaskAnnotationsChanged
  | OrvletWorkspaceAppControlCommand;

/**
 * An app control command of the agent (specs/app-control-tools.md) for the window that shows this
 * workspace. Only the renderer of the same workspace key applies it and answers with
 * `completeAppControlCommand`.
 */
export interface OrvletWorkspaceAppControlCommand {
  type: "workspace_app_control_command";
  workspacePath: string;
  workspaceIdentity?: string;
  commandId: string;
  /** The task whose agent asked. */
  sessionId: string;
  command: import("./app-control.js").AppControlUiCommand;
}

/**
 * A task's pinned chapters or suggested tasks changed in the Host task index
 * (specs/session-chapters.md, specs/suggested-tasks.md). Views of that task re-read them with
 * `listTaskAnnotations`; the task list itself is unchanged.
 */
export interface OrvletWorkspaceTaskAnnotationsChanged {
  type: "workspace_task_annotations_changed";
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
}

export interface OrvletWorkspaceSlashCommandsUpdate {
  type: "workspace_slash_commands_update";
  workspacePath: string;
  /**
   * remote workspace of / Command is a state of isolation, not only by workspacePath and distributed.
   * The same path may be different SSH/WSL/Docker session, brought up workspaceIdentity after service/UI can be under workspaceKey and to compare.
   */
  workspaceIdentity?: string;
  commands: OrvletSlashCommand[];
}

export interface OrvletWorkspaceConfigOptionsUpdate {
  type: "workspace_config_options_update";
  workspacePath: string;
  /**
   * Preheating is the same workspace Level identity status, remote scenes must be transmitted with the event workspaceIdentity.
   */
  workspaceIdentity?: string;
  configOptions: OrvletConfigOption[];
}

export interface OrvletWorkspaceTaskListChanged {
  type: "workspace_task_list_changed";
  workspacePath: string;
  workspaceIdentity?: string;
  taskId?: string;
  reason: "auto_archive" | "realtime_sync" | TaskRealtimeReason;
  taskMeta?: OrvletTaskMeta;
  /** Host It has been confirmed that the terminal should be made backdrop not read; ordinary status/resume/snapshot Closing cannot be carried. */
  unreadSignal?: "background_terminal";
}

export interface OrvletWorkspaceSessionMessageSendRequested {
  type: "workspace_session_message_send_requested";
  workspacePath: string;
  workspaceIdentity?: string;
  request: {
    content: string;
    createdAt: string;
    fromSessionId: string;
    messageId: string;
    requestId: string;
    toSessionId: string;
  };
}

// ---- error ----

export interface OrvletError {
  code: string;
  message: string;
  traceId?: TraceId;
  taskId?: string;
}

// ---- Persistence Format ----

export interface OrvletTaskSnapshotBody {
  refId: string;
  field: OrvletTaskSnapshotBodyField;
  content: string;
  hash: string;
  fullBytes: number;
}

export type OrvletTaskSnapshotRefKind = "tool_field" | "file_change_field";

export interface OrvletTaskSnapshotRefContent {
  kind: OrvletTaskSnapshotRefKind;
  refId: string;
  field: OrvletTaskSnapshotToolField | OrvletTaskSnapshotFileContentField;
  content: unknown;
  hash: string;
  fullBytes: number;
}

export interface OrvletTaskSnapshotToolCallsSlice {
  taskId: string;
  messageIndex: number;
  totalTools: number;
  startToolIndex: number;
  endToolIndexExclusive: number;
  tools: OrvletPersistedToolCall[];
}
