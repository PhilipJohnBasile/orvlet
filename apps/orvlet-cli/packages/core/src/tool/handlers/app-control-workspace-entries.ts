import {
  AppControlChangeSettingInputJsonSchema,
  AppControlChangeSettingInputSchema,
  AppControlOpenFileInputJsonSchema,
  AppControlOpenFileInputSchema,
  AppControlSetLayoutInputJsonSchema,
  AppControlSetLayoutInputSchema,
  AppControlShowPaneInputJsonSchema,
  AppControlShowPaneInputSchema,
  AppControlDraftFeedbackReportInputJsonSchema,
  AppControlDraftFeedbackReportInputSchema,
  AppControlUpdateTaskInputJsonSchema,
  AppControlUpdateTaskInputSchema,
} from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES, validateAppControlSetting } from "@orvlet/shared";
import type { ToolEntry } from "../types.js";
import {
  APP_CONTROL_VALIDATION_ERROR,
  withProject,
  entry,
  bool,
  str,
  num,
} from "./app-control-entry.js";

export function createAppControlWorkspaceEntries(): ToolEntry[] {
  return [
    entry({
      name: APP_CONTROL_TOOL_NAMES.updateTask,
      capability: "Rename, pin, archive or re-tag a task of this project",
      description:
        "Rename (title), pin or unpin (pinned), archive or restore (archived), or set the organizational tags (tags; replaces them outright, an empty list clears) of a task of this project. The user approves it first.",
      inputSchema: AppControlUpdateTaskInputJsonSchema,
      runtimeInputSchema: AppControlUpdateTaskInputSchema,
      resolveInput: withProject,
      validateInput: (input) => {
        const value = input as Record<string, unknown>;
        return value.title === undefined && value.pinned === undefined && value.archived === undefined && value.tags === undefined
          ? { result: false, errorCode: APP_CONTROL_VALIDATION_ERROR, message: "Pass title, pinned, archived or tags." }
          : { result: true };
      },
      toOperation: (input) => ({
        kind: "update_task",
        taskId: String(input.task_id),
        ...(str(input.title) ? { title: str(input.title) } : {}),
        ...(bool(input.pinned) !== undefined ? { pinned: bool(input.pinned) } : {}),
        ...(bool(input.archived) !== undefined ? { archived: bool(input.archived) } : {}),
        ...(Array.isArray(input.tags) ? { tags: input.tags.map(String) } : {}),
      }),
    }),
    entry({
      name: APP_CONTROL_TOOL_NAMES.showPane,
      capability: "Show a pane of this task's Orvlet window",
      description:
        "Show a pane of this task's Orvlet window: diff (review changes), terminal, browser (the built-in browser tab), plan (the latest plan of the open task) or files (the project's file tree). The user approves it first.",
      inputSchema: AppControlShowPaneInputJsonSchema,
      runtimeInputSchema: AppControlShowPaneInputSchema,
      toOperation: (input) => ({ kind: "show_pane", pane: input.pane as "diff" }),
    }),
    entry({
      name: APP_CONTROL_TOOL_NAMES.draftFeedbackReport,
      capability: "Draft a feedback report for the user to review",
      description:
        "Prepare a concise, factual issue report from this task and open it in Orvlet’s redacted Feedback dialog for review. After several consecutive tool failures, offer to prepare a report and use this tool if the user agrees. When the user flags an agent mistake, draft and show the report. This opens only the local preview; never open the browser or claim the issue was sent. The user alone chooses Open issue in browser.",
      inputSchema: AppControlDraftFeedbackReportInputJsonSchema,
      runtimeInputSchema: AppControlDraftFeedbackReportInputSchema,
      toOperation: (input) => ({ kind: "draft_feedback_report", title: String(input.title), body: String(input.body) }),
    }),
    entry({
      name: APP_CONTROL_TOOL_NAMES.openFile,
      capability: "Open a file of this project in Orvlet's side pane",
      description: "Open a file of this project in Orvlet's side pane, at a line when given. The user approves it first.",
      inputSchema: AppControlOpenFileInputJsonSchema,
      runtimeInputSchema: AppControlOpenFileInputSchema,
      toOperation: (input) => ({
        kind: "open_file",
        path: String(input.path),
        ...(num(input.line) !== undefined ? { line: num(input.line) } : {}),
      }),
    }),
    entry({
      name: APP_CONTROL_TOOL_NAMES.setLayout,
      capability: "Arrange this task's Orvlet window",
      description:
        "Arrange this task's Orvlet window: show or hide the sidebar, choose the sidebar view, turn the Needs attention filter on or off, use Split View, or bring the window forward. The user approves it first.",
      inputSchema: AppControlSetLayoutInputJsonSchema,
      runtimeInputSchema: AppControlSetLayoutInputSchema,
      validateInput: (input) =>
        Object.values(input as Record<string, unknown>).some((value) => value !== undefined)
          ? { result: true }
          : { result: false, errorCode: APP_CONTROL_VALIDATION_ERROR, message: "Change at least one part of the layout." },
      toOperation: (input) => ({
        kind: "set_layout",
        layout: {
          ...(bool(input.sidebar_visible) !== undefined ? { sidebarVisible: bool(input.sidebar_visible) } : {}),
          ...(str(input.sidebar_view) ? { sidebarView: input.sidebar_view as "folders" } : {}),
          ...(bool(input.sidebar_needs_attention) !== undefined
            ? { sidebarNeedsAttention: bool(input.sidebar_needs_attention) }
            : {}),
          ...(str(input.split) ? { split: input.split as "right" } : {}),
          ...(bool(input.focus_window) !== undefined ? { focusWindow: bool(input.focus_window) } : {}),
        },
      }),
    }),
    entry({
      name: APP_CONTROL_TOOL_NAMES.changeSetting,
      capability: "Change one harmless Orvlet setting",
      description:
        "Change one Orvlet setting from the safe list: theme (system, light, dark), font_size (12-20), task_notifications (true/false), notification_sound (true/false), sidebar_sort (updated, created, attention, manual). The user approves every change. Permission modes, credentials, providers and models, the sandbox, network, privacy and security settings can never be changed by the agent.",
      inputSchema: AppControlChangeSettingInputJsonSchema,
      runtimeInputSchema: AppControlChangeSettingInputSchema,
      // Refused before any prompt: only the allowlist reaches the user.
      validateInput: (input) => {
        const value = input as Record<string, unknown>;
        const checked = validateAppControlSetting(value.key, value.value);
        return checked.ok
          ? { result: true }
          : { result: false, errorCode: APP_CONTROL_VALIDATION_ERROR, message: checked.message };
      },
      resolveInput: (input) => {
        const value = input as Record<string, unknown>;
        const checked = validateAppControlSetting(value.key, value.value);
        return checked.ok
          ? { result: true, input: { key: checked.key, value: checked.value } }
          : { result: false, errorCode: APP_CONTROL_VALIDATION_ERROR, message: checked.message };
      },
      toOperation: (input) => ({
        kind: "change_setting",
        key: String(input.key),
        value: input.value as string | number | boolean,
      }),
    }),
  ];
}
