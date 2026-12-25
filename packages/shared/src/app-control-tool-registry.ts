/** Tool identities and approval groups shared by the app-control runtime and permission UI. */
export const APP_CONTROL_PERMISSION_RULE_KEY = "AppControl";

export const APP_CONTROL_FEEDBACK_REPORT_TITLE_LIMIT = 200;
export const APP_CONTROL_FEEDBACK_REPORT_BODY_LIMIT = 12_000;

export const APP_CONTROL_TOOL_NAMES = {
  drainTaskQueue: "app_drain_task_queue",
  moveTask: "app_move_task",
  readTaskQueue: "app_read_task_queue",
  readSession: "ReadSession",
  readTaskPending: "app_read_task_pending",
  listTasks: "app_list_tasks",
  getSettings: "app_get_settings",
  openTask: "app_open_task",
  createTask: "app_create_task",
  updateTask: "app_update_task",
  showPane: "app_show_pane",
  openFile: "app_open_file",
  setLayout: "app_set_layout",
  changeSetting: "app_change_setting",
  openInEditor: "app_open_in_editor",
  revealPath: "app_reveal_path",
  installMcpPreset: "app_install_mcp_preset",
  storageUsage: "app_storage_usage",
  cleanWorktrees: "app_clean_worktrees",
  listWorktrees: "app_list_worktrees",
  createWorktree: "app_create_worktree",
  worktreeStatus: "app_worktree_status",
  worktreeHandoff: "app_worktree_handoff",
  startReviewGuides: "app_start_review_guides",
  startTask: "app_start_task",
  delegateTask: "app_delegate_task",
  listWorkerModels: "app_list_worker_models",
  listWorkers: "app_list_workers",
  startWorker: "app_start_worker",
  readWorker: "app_read_worker",
  messageWorker: "app_message_worker",
  stopWorker: "app_stop_worker",
  recordWorkerGate: "app_record_worker_gate",
  completeWorker: "app_complete_worker",
  archiveWorker: "app_archive_worker",
  messageTask: "app_message_task",
  setInboundMessagePolicy: "app_set_inbound_message_policy",
  listPendingMessages: "app_list_pending_messages",
  resolvePendingMessage: "app_resolve_pending_message",
  waitTaskIdle: "app_wait_task_idle",
  interruptTask: "app_interrupt_task",
  searchTasks: "app_search_tasks",
  setTaskConfig: "app_set_task_config",
  draftFeedbackReport: "app_draft_feedback_report",
  addProjectFolder: "app_add_project_folder",
  createBranch: "app_create_branch",
  planTrainingJob: "app_plan_training_job",
  startTrainingJob: "app_start_training_job",
} as const;

export type AppControlToolName = (typeof APP_CONTROL_TOOL_NAMES)[keyof typeof APP_CONTROL_TOOL_NAMES];

/** `read` never asks; the other groups are the rule content of the `AppControl` key. */
export type AppControlGroup = "read" | "tasks" | "view" | "settings";

const TOOL_GROUPS: Record<AppControlToolName, AppControlGroup> = {
  app_drain_task_queue: "tasks",
  app_move_task: "tasks",
  app_read_task_queue: "read",
  ReadSession: "read",
  app_read_task_pending: "read",
  app_list_tasks: "read",
  app_get_settings: "read",
  app_open_task: "tasks",
  app_create_task: "tasks",
  app_update_task: "tasks",
  app_show_pane: "view",
  app_open_file: "view",
  app_set_layout: "view",
  app_change_setting: "settings",
  app_open_in_editor: "view",
  app_reveal_path: "view",
  app_install_mcp_preset: "settings",
  app_storage_usage: "read",
  app_clean_worktrees: "tasks",
  app_list_worktrees: "read",
  app_create_worktree: "tasks",
  app_worktree_status: "read",
  app_worktree_handoff: "tasks",
  app_start_review_guides: "tasks",
  app_start_task: "tasks",
  app_delegate_task: "tasks",
  app_list_worker_models: "read",
  app_list_workers: "read",
  app_start_worker: "tasks",
  app_read_worker: "read",
  app_message_worker: "tasks",
  app_stop_worker: "tasks",
  app_record_worker_gate: "tasks",
  app_complete_worker: "tasks",
  app_archive_worker: "tasks",
  app_message_task: "tasks",
  app_set_inbound_message_policy: "tasks",
  app_list_pending_messages: "read",
  app_resolve_pending_message: "tasks",
  app_wait_task_idle: "read",
  app_interrupt_task: "tasks",
  app_search_tasks: "read",
  app_set_task_config: "tasks",
  app_draft_feedback_report: "view",
  app_add_project_folder: "tasks",
  app_create_branch: "tasks",
  app_plan_training_job: "read",
  app_start_training_job: "tasks",
};

export function isAppControlToolName(name: string | null | undefined): name is AppControlToolName {
  return typeof name === "string" && Object.hasOwn(TOOL_GROUPS, name);
}

export function appControlToolGroup(name: AppControlToolName): AppControlGroup {
  return TOOL_GROUPS[name];
}
