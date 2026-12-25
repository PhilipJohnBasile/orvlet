// App control tools (specs/app-control-tools.md). The protocol host implements this port per
// session by sending `interaction/appControl` to the Host that runs the task, with the runtime's own
// workspace binding. The model never chooses a workspace, a window or a Host. The operation and
// result types structurally mirror `appControlOperationSchema` and `orvletAppControlResponseSchema`
// in @orvlet/shared (zod v4); the protocol boundary validates both directions.

import type { AppControlOperation, AppControlWorkerWorkflow, TrainingAgentJob, TrainingAgentPlan } from "@orvlet/shared";

type AppControlWorkerWorkflowOperation = Extract<
  AppControlOperation,
  { kind: "record_worker_gate" | "complete_worker" | "archive_worker" }
>;

export type AppControlPortOperation =
  | Extract<AppControlOperation, { kind: "read_session" }>
  | Extract<AppControlOperation, { kind: "read_task_pending" | "read_task_queue" | "drain_task_queue" | "move_task" }>
  | { kind: "list_tasks"; query?: string; includeArchived?: boolean; limit?: number }
  | { kind: "get_settings" }
  | { kind: "open_task"; taskId: string }
  | { kind: "create_task"; title?: string; open: boolean }
  | { kind: "start_task"; prompt: string; title?: string; open: boolean }
  | { kind: "list_worker_models" }
  | { kind: "list_workers" }
  | Extract<AppControlOperation, { kind: "start_worker" }>
  | { kind: "read_worker"; taskId: string; characterLimit?: number }
  | { kind: "message_worker"; taskId: string; message: string }
  | { kind: "stop_worker"; taskId: string }
  | AppControlWorkerWorkflowOperation
  | { kind: "message_task"; taskId: string; messageId: string; message: string }
  | { kind: "set_inbound_message_policy"; policy: "accept" | "hold" | "refuse" }
  | { kind: "list_pending_messages" }
  | {
      kind: "resolve_pending_message";
      messageId: string;
      fromTaskId: string;
      messagePreview: string;
      decision: "accept" | "refuse";
    }
  | { kind: "wait_task_idle"; taskId: string; timeoutMs?: number }
  | { kind: "interrupt_task"; taskId: string }
  | { kind: "search_tasks"; query: string; includeArchived?: boolean; limit?: number }
  | Extract<AppControlOperation, { kind: "set_task_config" }>
  | { kind: "add_project_folder"; path: string; reason?: string }
  | { kind: "training_plan"; job: TrainingAgentJob; successCriteria: string[] }
  | { kind: "training_start"; plan: TrainingAgentPlan }
  | { kind: "create_branch"; name: string; switch: boolean }
  | { kind: "update_task"; taskId: string; title?: string; pinned?: boolean; archived?: boolean; tags?: string[] }
  | { kind: "show_pane"; pane: "diff" | "terminal" | "browser" | "plan" | "files" }
  | { kind: "draft_feedback_report"; title: string; body: string }
  | { kind: "open_file"; path: string; line?: number }
  | {
      kind: "set_layout";
      layout: {
        sidebarVisible?: boolean;
        sidebarView?: "folders" | "collections" | "timeline";
        sidebarNeedsAttention?: boolean;
        split?: "right" | "down" | "close" | "focus_next" | "focus_previous";
        focusWindow?: boolean;
      };
    }
  | { kind: "change_setting"; key: string; value: string | number | boolean }
  | { kind: "open_in_editor"; path?: string; editor?: string; line?: number; column?: number }
  | { kind: "reveal_path"; path?: string }
  | { kind: "install_mcp_preset"; name: string }
  | { kind: "delegate_task"; environment: string; projectId?: string; prompt: string }
  | { kind: "storage_usage"; category?: "all" | "models" | "logs" | "worktrees" | "cache" }
  | { kind: "clean_worktrees"; dryRun?: boolean; olderThanDays?: number }
  | { kind: "list_worktrees" }
  | { kind: "worktree_status" }
  | {
      kind: "worktree_handoff";
      direction?: "auto" | "to_worktree" | "to_checkout";
      mode?: "merge" | "cherry-pick" | "squash";
      squashMessage?: string;
      name?: string;
    }
  | { kind: "create_worktree"; name?: string; baseRef?: string }
  | { kind: "start_review_guides"; pullRequests: number[]; instructions?: string };

export interface AppControlPortTaskSummary {
  taskId: string;
  title: string;
  pinned: boolean;
  archived: boolean;
  status?: string;
  branch?: string;
  updatedAt?: number;
  current: boolean;
  workerWorkflow?: AppControlWorkerWorkflow;
  workerCanComplete?: boolean;
  workerCanArchive?: boolean;
  /** Row 3176: the task is waiting on its user (approval or answer); the user answers in its window. */
  pending?: { kind: "permission" | "userInput"; toolName?: string };
  /** Row 3176: the task's organizational tags, when it has any. */
  tags?: string[];
}

export interface AppControlPortWorkerModel {
  providerId: string;
  modelId: string;
  providerName: string;
  name: string;
  /** Missing means the available reasoning choices are unknown; [] means known to be unsupported. */
  reasoningLevels?: string[];
  defaultReasoningLevel?: string;
}

export interface AppControlPortPendingMessage {
  messageId: string;
  fromTaskId: string;
  fromTaskTitle?: string;
  content: string;
  createdAt: number;
}

export type AppControlPortResult =
  | {
      ok: true;
      message: string;
      project?: string;
      tasks?: AppControlPortTaskSummary[];
      task?: AppControlPortTaskSummary;
      workers?: AppControlPortTaskSummary[];
      workerModels?: AppControlPortWorkerModel[];
      workerContent?: string;
      messageId?: string;
      inboundMessagePolicy?: "accept" | "hold" | "refuse";
      pendingMessages?: AppControlPortPendingMessage[];
      sessionPage?: import("@orvlet/shared").AppControlSessionPage;
      taskIdle?: boolean;
      /** Row 3176 (`set_task_config`): what the task's model and permission mode are now. */
      taskModel?: { providerId: string; modelId: string; reasoningLevel?: string };
      taskWorkspace?: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams["destination"] & { taskId: string };
      taskMode?: string;
      taskPending?: import("@orvlet/shared").AppControlTaskPendingReadResult;
      taskQueue?: import("@orvlet/shared/mcp-bridge").McpBridgeResult<"tasks.queue">;
      settings?: Record<string, string | number | boolean>;
      trainingPlan?: TrainingAgentPlan;
      storage?: Record<string, string | number>;
      worktrees?: Array<{ path: string; branch?: string; status?: string }>;
    }
  | {
      ok: false;
      code: "stale_cursor" | "refused" | "not_found" | "not_applied" | "unavailable" | "failed";
      message: string;
    };

export interface AppControlPort {
  execute(input: {
    sessionId: string;
    /** Stable tool-layer identity for a task start or message. An explicit retry permits only receipt lookup. */
    requestId?: string;
    retryOf?: string;
    operation: AppControlPortOperation;
    callerPolicy?: import("@orvlet/shared").AppControlCallerPolicy;
    abortSignal?: AbortSignal;
  }): Promise<AppControlPortResult>;
}
