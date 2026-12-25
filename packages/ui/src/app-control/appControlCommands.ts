import {
  appControlUiCommandSchema,
  validateAppControlSetting,
  type AppControlPane,
  type AppControlSettingKey,
  type AppControlSettings,
  type AppControlUiCommand,
} from "@orvlet/shared";

/**
 * What the workspace App lends the agent's app control commands (specs/app-control-tools.md). Each
 * member is an existing hook or store action; nothing here adds a privileged path.
 */
export interface AppControlWindowHost {
  moveTask?(taskId: string, workspace: string): Promise<AppControlApplyResult>;
  drainTaskQueue?(taskId: string, mode: "send" | "discard"): Promise<AppControlApplyResult>;
  readTaskQueue?(taskId: string): Promise<AppControlApplyResult>;
  readTaskPending?(taskId: string): Promise<AppControlApplyResult>;
  /** Set when the workspace is read-only (an unavailable local folder). */
  readOnlyReason?: string;
  selectTask(taskId: string): void;
  openDiff(): void;
  openTerminal(): void;
  /** False when this window has no built-in browser. */
  openBrowser(): boolean;
  /** False when the open task shows no plan. */
  openLatestPlan(): boolean;
  /** False when the file tree could not be shown. */
  openFileTree(): boolean;
  openFile(path: string, line?: number): void;
  isSidebarVisible(): boolean;
  toggleSidebar(): void;
  /** False when the sidebar is not shown. */
  setSidebarView(view: "folders" | "collections" | "timeline"): boolean;
  setSidebarNeedsAttention(on: boolean): void;
  runSplit(action: "right" | "down" | "close" | "focus_next" | "focus_previous"): boolean;
  focusWindow(): void;
  readSettings(): AppControlSettings;
  applySetting(key: AppControlSettingKey, value: string | number | boolean): void;
  /** Opens an absolute path in an external editor through the platform service; reports the real outcome. */
  openInEditor(path: string, editor?: string): Promise<AppControlApplyResult>;
  /** Shows an absolute path in Finder through the platform service; reports the real outcome. */
  revealPath(path: string): Promise<AppControlApplyResult>;
  /** Opens Settings → MCP with the saved preset `name` ready to confirm; reports whether the preset exists. */
  installMcpPreset(name: string): Promise<AppControlApplyResult>;
  /** Starts a task on a linked environment through Main's delegation service (row 3027); reports the real outcome. */
  delegateTask(request: { environment: string; projectId?: string; projectName?: string; prompt: string; parentTaskId: string }): Promise<AppControlApplyResult>;
  /** Opens an agent-written report in the local, redacted Feedback dialog. */
  openFeedbackReport(draft: { title: string; body: string }): void;
}

export interface AppControlApplyResult {
  ok: boolean;
  message: string;
  settings?: AppControlSettings;
  taskWorkspace?: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams["destination"] & { taskId: string };
  taskPending?: import("@orvlet/shared").AppControlTaskPendingReadResult;
  taskQueue?: import("@orvlet/shared/mcp-bridge").McpBridgeResult<"tasks.queue">;
}

const PANE_LABELS: Record<AppControlPane, string> = {
  diff: "the diff pane",
  terminal: "a terminal",
  browser: "the built-in browser",
  plan: "the latest plan",
  files: "the file tree",
};

function showPane(pane: AppControlPane, host: AppControlWindowHost): AppControlApplyResult {
  if (host.readOnlyReason && (pane === "diff" || pane === "terminal" || pane === "files")) {
    return { ok: false, message: `This project is read-only here: ${host.readOnlyReason}` };
  }
  switch (pane) {
    case "diff":
      host.openDiff();
      break;
    case "terminal":
      host.openTerminal();
      break;
    case "browser":
      if (!host.openBrowser()) return { ok: false, message: "This window has no built-in browser." };
      break;
    case "plan":
      if (!host.openLatestPlan()) return { ok: false, message: "The open task shows no plan." };
      break;
    case "files":
      if (!host.openFileTree()) return { ok: false, message: "The file tree could not be shown." };
      break;
  }
  return { ok: true, message: `Showing ${PANE_LABELS[pane]}.` };
}

function setLayout(
  layout: Extract<AppControlUiCommand, { kind: "set_layout" }>["layout"],
  host: AppControlWindowHost,
): AppControlApplyResult {
  const done: string[] = [];
  const failed: string[] = [];
  if (layout.sidebarVisible !== undefined) {
    if (host.isSidebarVisible() !== layout.sidebarVisible) host.toggleSidebar();
    done.push(layout.sidebarVisible ? "showed the sidebar" : "hid the sidebar");
  }
  if (layout.sidebarView) {
    if (host.setSidebarView(layout.sidebarView)) done.push(`sidebar view ${layout.sidebarView}`);
    else failed.push("the sidebar view (the sidebar is hidden)");
  }
  if (layout.sidebarNeedsAttention !== undefined) {
    host.setSidebarNeedsAttention(layout.sidebarNeedsAttention);
    done.push(`Needs attention filter ${layout.sidebarNeedsAttention ? "on" : "off"}`);
  }
  if (layout.split) {
    if (host.runSplit(layout.split)) done.push(`Split View ${layout.split.replace("_", " ")}`);
    else failed.push("Split View (not available in this window)");
  }
  if (layout.focusWindow) {
    host.focusWindow();
    done.push("brought the window forward");
  }
  if (done.length === 0) return { ok: false, message: `Nothing changed: ${failed.join("; ")}.` };
  return {
    ok: true,
    message: `Done: ${done.join(", ")}.${failed.length > 0 ? ` Not done: ${failed.join("; ")}.` : ""}`,
  };
}

/** Applies one validated command; an invalid command changes nothing. */
export function applyAppControlCommand(raw: unknown, host: AppControlWindowHost): AppControlApplyResult {
  const parsed = appControlUiCommandSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, message: "The window refused an invalid command." };
  const command = parsed.data;
  switch (command.kind) {
    case "open_task":
      host.selectTask(command.taskId);
      return { ok: true, message: "Opened the task." };
    case "show_pane":
      return showPane(command.pane, host);
    case "draft_feedback_report":
      host.openFeedbackReport({ title: command.title, body: command.body });
      return { ok: true, message: "Opened the report preview for review." };
    case "open_file":
      if (host.readOnlyReason) return { ok: false, message: `This project is read-only here: ${host.readOnlyReason}` };
      host.openFile(command.path, command.line);
      return { ok: true, message: `Opened ${command.path}${command.line ? ` at line ${command.line}` : ""}.` };
    case "set_layout":
      return setLayout(command.layout, host);
    case "read_settings":
      return { ok: true, message: "Read the settings.", settings: host.readSettings() };
    case "change_setting": {
      // Checked again here: the window applies only the allowlist, whatever reached it.
      const checked = validateAppControlSetting(command.key, command.value);
      if (!checked.ok) return { ok: false, message: checked.message };
      host.applySetting(checked.key, checked.value);
      return {
        ok: true,
        message: `Changed ${checked.key} to ${String(checked.value)}.`,
        // The stores update after this call returns; report the value just applied.
        settings: { ...host.readSettings(), [checked.key]: checked.value } as AppControlSettings,
      };
    }
    case "move_task":
    case "drain_task_queue":
    case "read_task_pending":
    case "read_task_queue":
    case "open_in_editor":
    case "reveal_path":
    case "install_mcp_preset":
    case "delegate_task":
      // Platform commands finish asynchronously: run them with runAppControlCommand.
      return { ok: false, message: "The window could not apply the change." };
  }
}

/**
 * Runs one relayed command and resolves with its real outcome: the editor and Finder commands wait
 * for the platform service, every other command is applied at once by applyAppControlCommand.
 */
export async function runAppControlCommand(raw: unknown, host: AppControlWindowHost): Promise<AppControlApplyResult> {
  const parsed = appControlUiCommandSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, message: "The window refused an invalid command." };
  const command = parsed.data;
  if (command.kind === "move_task") {
    if (host.readOnlyReason) return { ok: false, message: host.readOnlyReason };
    return host.moveTask?.(command.taskId, command.workspace) ?? { ok: false, message: "This window cannot move tasks." };
  }
  if (command.kind === "drain_task_queue") {
    if (host.readOnlyReason) return { ok: false, message: host.readOnlyReason };
    return host.drainTaskQueue?.(command.taskId, command.mode) ?? { ok: false, message: "This window cannot drain queues." };
  }
  if (command.kind === "read_task_pending") return host.readTaskPending?.(command.taskId) ?? { ok: false, message: "Pending requests are unavailable in this window." };
  if (command.kind === "read_task_queue") return host.readTaskQueue?.(command.taskId) ?? { ok: false, message: "The live queue is unavailable in this window." };
  if (command.kind === "open_in_editor") {
    if (host.readOnlyReason) return { ok: false, message: `This project is read-only here: ${host.readOnlyReason}` };
    return host.openInEditor(command.path, command.editor);
  }
  if (command.kind === "reveal_path") return host.revealPath(command.path);
  if (command.kind === "install_mcp_preset") return host.installMcpPreset(command.name);
  if (command.kind === "delegate_task") {
    const { kind: _kind, ...request } = command;
    return host.delegateTask(request);
  }
  return applyAppControlCommand(command, host);
}
