/* oxlint-disable eslint(max-lines) -- One catalog of app-control operations, prompts and schemas; a split would scatter the tool list. */
import { trainingPromptTargets } from "./permissionAppControlTraining.js";
import { describeStartReviewGuides } from "./permissionAppControlGuides.js";
import { describeDelegateTask } from "./permissionAppControlDelegate.js";
import {
  appControlToolGroup,
  isAppControlToolName,
  validateAppControlSetting,
  type AppControlToolName,
} from "@orvlet/shared";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";
import type { PermissionPresentation } from "./permissionPresentationTypes.js";
import { describeLayout, describeTaskUpdate, message, read, target } from "./permissionAppControlHelpers.js";

/**
 * Prompts of the app control tools (specs/app-control-tools.md): what Orvlet's agent wants to do to
 * Orvlet itself, in which project, and the exact subject. The project name comes from the runtime.
 */

export function isAppControlPermissionTool(toolName: string | null | undefined): toolName is AppControlToolName {
  return isAppControlToolName(toolName);
}

const PANE_IDS: Record<string, string> = {
  diff: "permission.appControl.pane.diff",
  terminal: "permission.appControl.pane.terminal",
  browser: "permission.appControl.pane.browser",
  plan: "permission.appControl.pane.plan",
  files: "permission.appControl.pane.files",
};

const SETTING_IDS: Record<string, string> = {
  theme: "permission.appControl.setting.theme",
  font_size: "permission.appControl.setting.fontSize",
  task_notifications: "permission.appControl.setting.taskNotifications",
  notification_sound: "permission.appControl.setting.notificationSound",
  sidebar_sort: "permission.appControl.setting.sidebarSort",
};

export function describeAppControlRequest(
  toolName: AppControlToolName,
  input: Record<string, unknown> | null,
): PermissionPresentation {
  const group = appControlToolGroup(toolName);
  const project = read(input, "project") ?? "this project";
  const risk = message(
    group === "settings"
      ? "permission.risk.appControl.settings"
      : group === "tasks"
        ? "permission.risk.appControl.tasks"
        : "permission.risk.appControl.view",
  );
  const base = { category: "appControl" as const, risk };
  const taskId = read(input, "task_id");
  const taskTargets = taskId ? [target("text", "permission.target.task", taskId)] : [];

  switch (toolName) {
    case "app_drain_task_queue": return {
      ...base, highRisk: true,
      action: message("permission.action.appControl.drainTaskQueue"),
      title: message("permission.title.appControl.drainTaskQueue", { project }),
      targets: [...taskTargets, target("text", "permission.target.appControl.queueMode", read(input, "mode") === "discard" ? "Discard queued messages without sending" : "Send queued messages now (Join)")],
    };
    case "app_move_task": return {
      ...base, highRisk: true,
      action: message("permission.action.appControl.moveTask"),
      title: message("permission.title.appControl.moveTask", { project }),
      targets: [...taskTargets, ...(read(input, "source_workspace") ? [target("text", "permission.target.appControl.sourceWorkspace", read(input, "source_workspace")!)] : []), target("text", "permission.target.appControl.destinationWorkspace", read(input, "workspace") ?? "")],
    };
    case "app_create_task": {
      const title = read(input, "title");
      return {
        ...base,
        action: message("permission.action.appControl.createTask"),
        title: message("permission.title.appControl.createTask", { project }),
        targets: title ? [target("text", "permission.target.taskTitle", title)] : [],
      };
    }
    case "app_start_task": {
      const title = read(input, "title");
      const prompt = read(input, "prompt") ?? "";
      return {
        ...base,
        action: message("permission.action.appControl.startTask"),
        title: message("permission.title.appControl.startTask", { project }),
        risk: message("permission.risk.appControl.startTask"),
        highRisk: true,
        targets: [
          ...(title ? [target("text", "permission.target.taskTitle", title)] : []),
          ...(read(input, "isolation") === "worktree"
            ? [target("text", "permission.target.appControl.runsIn", "A new worktree on its own branch; this project folder is not changed")]
            : []),
          target("text", "permission.target.appControl.firstMessage", prompt),
        ],
        // The whole message is one click away; the target line is clipped.
        ...(prompt.length > 300
          ? { code: prompt, codeToggle: { show: "permission.appControl.showMessage", hide: "permission.appControl.hideMessage" } }
          : {}),
      };
    }
    case "app_start_training_job":
      return {
        ...base,
        action: message("permission.action.appControl.startTrainingJob"),
        title: message("permission.title.appControl.startTrainingJob", { project }),
        risk: message("permission.risk.appControl.startTrainingJob"),
        highRisk: true,
        targets: trainingPromptTargets(input, (key, value) => target("text", key, value)),
      };
    case "app_start_worker": {
      const title = read(input, "title");
      const prompt = read(input, "prompt") ?? "";
      const providerId = read(input, "provider_id");
      const modelId = read(input, "model_id");
      const model = providerId && modelId ? `${providerId} / ${modelId}` : "unknown provider/model";
      const reasoning = read(input, "reasoning_level") ?? "Provider default";
      return {
        ...base,
        action: message("permission.action.appControl.startWorker"),
        title: message("permission.title.appControl.startWorker", { project, model }),
        risk: message("permission.risk.appControl.startWorker"),
        highRisk: true,
        targets: [
          ...(title ? [target("text", "permission.target.taskTitle", title)] : []),
          target("text", "permission.target.appControl.workerModel", model),
          target("text", "permission.target.appControl.workerReasoning", reasoning),
          target(
            "text",
            "permission.target.appControl.workerWorkflow",
            "Review → fix if requested → tests → ledger → explicitly approved merge-to-main → completion → archive",
          ),
          target("text", "permission.target.appControl.firstMessage", prompt),
        ],
        ...(prompt.length > 300
          ? { code: prompt, codeToggle: { show: "permission.appControl.showMessage", hide: "permission.appControl.hideMessage" } }
          : {}),
      };
    }
    case "app_open_task":
      return {
        ...base,
        action: message("permission.action.appControl.openTask"),
        title: message("permission.title.appControl.openTask"),
        targets: taskTargets,
      };
    case "app_update_task": {
      const kind = describeTaskUpdate(input);
      const title = read(input, "title");
      const tags = Array.isArray(input?.tags) ? input.tags.map(String).join(", ") : undefined;
      return {
        ...base,
        action: message(`permission.action.appControl.${kind}Task`),
        title: message(`permission.title.appControl.${kind}Task`, { project }),
        targets: [
          ...taskTargets,
          ...(title ? [target("text", "permission.target.taskTitle", title)] : []),
          ...(tags !== undefined ? [target("text", "permission.target.taskTags", tags || "(none)")] : []),
        ],
      };
    }
    case "app_delegate_task": return describeDelegateTask(base, input);
    case "app_message_task": {
      const content = read(input, "message") ?? "";
      return {
        ...base,
        action: message("Send a task message"),
        title: message("Allow Orvlet's agent to send a message to another task in {project}?", { project }),
        risk: message("The destination task receives this exact message. Its saved policy can accept, hold, or refuse it; every send requires your approval."),
        highRisk: true,
        targets: [
          ...(taskId ? [target("text", "permission.target.task", taskId)] : []),
          target("text", "Message", content),
        ],
        ...(content.length > 300
          ? { code: content, codeToggle: { show: "permission.appControl.showMessage", hide: "permission.appControl.hideMessage" } }
          : {}),
      };
    }
    case "app_wait_task_idle": {
      // Found by the real Electron acceptance: this always-ask prompt fell through to the generic
      // read wording ("changes what this window shows") and showed raw JSON instead of its target.
      const timeoutMs = Number(read(input, "timeout_ms") ?? 20_000), seconds = Number.isFinite(timeoutMs) ? Math.max(1, Math.round(Math.min(timeoutMs, 20_000) / 1000)) : 20;
      return { ...base, action: message("Wait for a task to go idle"),
        title: message("Allow Orvlet's agent to wait until another task in {project} goes idle?", { project }),
        risk: message("This task waits up to {seconds} s and is told whether the other task reached an idle point. The other task is not changed.", { seconds }),
        targets: [...taskTargets, target("text", "Wait", `Up to ${seconds} s`)] };
    }
    case "app_interrupt_task":
      return { ...base, action: message("Interrupt another task"), highRisk: true, targets: taskTargets,
        title: message("Allow Orvlet's agent to interrupt a running task in {project}?", { project }),
        risk: message("The other task's current run stops. The task and its transcript stay.") };
    case "app_set_task_config": {
      const modelInput = typeof input?.model === "object" && input.model !== null ? (input.model as Record<string, unknown>) : undefined;
      const provider = typeof modelInput?.provider === "string" ? modelInput.provider : undefined;
      const modelId = typeof modelInput?.model === "string" ? modelInput.model : undefined;
      const reasoning = typeof modelInput?.reasoning_level === "string" ? modelInput.reasoning_level : undefined;
      const mode = read(input, "mode");
      const changes: string[] = [];
      if (provider !== undefined && modelId !== undefined) {
        changes.push(`model ${provider}/${modelId}${reasoning !== undefined ? ` (${reasoning})` : ""}`);
      }
      if (mode !== undefined) changes.push(`permission mode ${mode}`);
      return {
        ...base,
        action: message("Change another task's model or mode"),
        title: message("Allow Orvlet's agent to change a task's model or permission mode in {project}?", { project }),
        risk: message("The other task starts using what you approve from its next message. Only choices that task itself offers can be set."),
        highRisk: true,
        targets: [...taskTargets, target("text", "Change", changes.join(" and ") || "nothing named")],
      };
    }
    case "app_set_inbound_message_policy": {
      const policy = read(input, "policy") ?? "";
      return {
        ...base,
        action: message("Change inbound message policy"),
        title: message("Allow Orvlet's agent to change how this task handles messages in {project}?", { project }),
        risk: message("Future messages from other tasks may enter this task's normal input automatically, wait for review, or be refused."),
        highRisk: true,
        targets: [target("text", "Change", `This task will ${policy} messages from other tasks.`)],
      };
    }
    case "app_resolve_pending_message": {
      const sender = read(input, "from_task_id") ?? "";
      const preview = read(input, "message_preview") ?? "";
      const messageId = read(input, "message_id") ?? "";
      const decision = read(input, "decision") ?? "";
      return {
        ...base,
        action: message("Resolve a held task message"),
        title: message("Allow Orvlet's agent to {decision} this held message in {project}?", { decision, project }),
        risk: message("The held content is untrusted. Accepting admits it to this task's normal input; refusing discards this message."),
        highRisk: true,
        targets: [
          ...(sender ? [target("text", "permission.target.task", sender)] : []),
          ...(messageId ? [target("text", "Change", `Message ${messageId}: ${decision}`)] : []),
          target("text", "Held message", preview),
        ],
        ...(preview.length > 300
          ? { code: preview, codeToggle: { show: "permission.appControl.showMessage", hide: "permission.appControl.hideMessage" } }
          : {}),
      };
    }
    case "app_record_worker_gate": {
      const gate = read(input, "gate") ?? "unknown gate";
      const result = read(input, "result") ?? "unknown result";
      const evidence = read(input, "evidence") ?? "";
      return {
        ...base,
        action: message("permission.action.appControl.changeTask"),
        title: message("permission.title.appControl.changeTask", { project }),
        highRisk: true,
        targets: [
          ...taskTargets,
          target("text", "permission.target.appControl.workerGate", `${gate}: ${result}`),
          target("text", "permission.target.change", evidence),
        ],
        ...(evidence.length > 300
          ? { code: evidence, codeToggle: { show: "permission.appControl.showMessage", hide: "permission.appControl.hideMessage" } }
          : {}),
      };
    }
    case "app_complete_worker":
      return {
        ...base,
        action: message("permission.action.appControl.changeTask"),
        title: message("permission.title.appControl.changeTask", { project }),
        highRisk: true,
        targets: [...taskTargets, target("text", "permission.target.appControl.workerGate", "All required workflow gates are resolved; mark this terminal worker complete")],
      };
    case "app_archive_worker":
      return {
        ...base,
        action: message("permission.action.appControl.archiveTask"),
        title: message("permission.title.appControl.archiveTask", { project }),
        highRisk: true,
        targets: [...taskTargets, target("text", "permission.target.appControl.workerGate", "Manually archive this direct worker task; completion and workflow gates are not required")],
      };
    case "app_draft_feedback_report": {
      const title = typeof input?.title === "string" ? input.title.trim() : "";
      return {
        ...base,
        action: message("permission.action.appControl.draftFeedbackReport"),
        title: message("permission.title.appControl.draftFeedbackReport"),
        risk: message("permission.risk.appControl.draftFeedbackReport"),
        targets: [
          target(
            "text",
            "permission.target.appControl.feedbackTitle",
            title
              ? redactSecretTextWithCount(title, { emails: true }).text
              : "Feedback draft for this task",
          ),
        ],
      };
    }
    case "app_show_pane": {
      const pane = read(input, "pane") ?? "";
      return {
        ...base,
        action: message("permission.action.appControl.showPane"),
        title: message(PANE_IDS[pane] ? `${PANE_IDS[pane]}.title` : "permission.title.appControl.showPane"),
        targets: [],
      };
    }
    case "app_open_file": {
      const path = read(input, "path");
      const line = read(input, "line");
      return {
        ...base,
        action: message("permission.action.appControl.openFile"),
        title: message("permission.title.appControl.openFile"),
        targets: path ? [target("file", "permission.target.file", line ? `${path}:${line}` : path)] : [],
      };
    }
    case "app_open_in_editor": {
      const path = read(input, "path") ?? project;
      return {
        ...base,
        action: message("permission.action.appControl.openInEditor"),
        title: message("permission.title.appControl.openInEditor"),
        targets: [target("file", "permission.target.file", path)],
      };
    }
    case "app_reveal_path": {
      const path = read(input, "path") ?? project;
      return {
        ...base,
        action: message("permission.action.appControl.revealPath"),
        title: message("permission.title.appControl.revealPath"),
        targets: [target("file", "permission.target.file", path)],
      };
    }
    case "app_install_mcp_preset": {
      const name = read(input, "name") ?? "";
      return {
        ...base,
        action: message("permission.action.appControl.installMcpPreset"),
        title: message("permission.title.appControl.installMcpPreset"),
        targets: [target("file", "permission.target.mcpPreset", name)],
      };
    }
    case "app_add_project_folder": {
      const path = read(input, "path") ?? "";
      const reason = read(input, "reason");
      return {
        ...base,
        action: message("permission.action.appControl.addProjectFolder"),
        title: message("permission.title.appControl.addProjectFolder", { project }),
        risk: message("permission.risk.appControl.addProjectFolder"),
        highRisk: true,
        targets: [
          target("file", "permission.target.folder", path),
          ...(reason ? [target("text", "permission.target.appControl.reason", reason)] : []),
        ],
      };
    }
    case "app_create_branch": {
      const name = read(input, "name") ?? "";
      const switchTo = input?.switch !== false;
      return {
        ...base,
        action: message(
          switchTo ? "permission.action.appControl.createAndSwitchBranch" : "permission.action.appControl.createBranch",
        ),
        risk: message("permission.risk.appControl.createBranch"),
        title: message(
          switchTo ? "permission.title.appControl.createAndSwitchBranch" : "permission.title.appControl.createBranch",
          { project, branch: name },
        ),
        targets: [
          target("text", "permission.target.appControl.branch", name),
          target(
            "text",
            "permission.target.change",
            switchTo
              ? "Creates the branch from the current commit and checks it out. Uncommitted changes stay. Nothing is pushed."
              : "Creates the branch from the current commit. The checked-out branch stays. Nothing is pushed.",
          ),
        ],
      };
    }
    case "app_start_review_guides":
      return describeStartReviewGuides(base, input, project);
    case "app_worktree_handoff": {
      const direction = read(input, "direction") ?? "auto";
      const mode = read(input, "mode");
      return {
        ...base,
        action: message("permission.action.appControl.worktreeHandoff"),
        risk: message("permission.risk.appControl.worktreeHandoff"),
        title: message("permission.title.appControl.worktreeHandoff", { project }),
        targets: [
          target("text", "permission.target.appControl.direction", direction === "to_worktree" ? "To a new worktree" : direction === "to_checkout" ? "To the project checkout" : "Follows where this task runs"),
          ...(mode ? [target("text", "permission.target.appControl.mode", mode)] : []),
        ],
      };
    }
    case "app_create_worktree": {
      const name = read(input, "name");
      const baseRef = read(input, "base_ref");
      return {
        ...base,
        action: message("permission.action.appControl.createWorktree"),
        risk: message("permission.risk.appControl.createWorktree"),
        title: message("permission.title.appControl.createWorktree", { project }),
        targets: [
          ...(name ? [target("text", "permission.target.appControl.name", name)] : []),
          target("text", "permission.target.appControl.startingPoint", baseRef ?? "The project's current commit"),
          target(
            "text",
            "permission.target.change",
            "Creates a managed worktree on a new branch. The project folder is not changed and no task is started.",
          ),
        ],
      };
    }
    case "app_clean_worktrees": {
      // dry_run defaults to true: only an explicit false prunes.
      const prune = input?.dry_run === false;
      return {
        ...base,
        action: message(prune ? "permission.action.appControl.cleanWorktrees" : "permission.action.appControl.listWorktrees"),
        risk: message("permission.risk.appControl.cleanWorktrees"),
        title: message(prune ? "permission.title.appControl.cleanWorktrees" : "permission.title.appControl.listWorktrees", {
          project,
        }),
        targets: [
          target(
            "text",
            "permission.target.change",
            prune
              ? "Removes Git's records of worktrees whose folder is gone. No folder or branch is deleted."
              : "Dry run: lists what would be pruned and changes nothing.",
          ),
        ],
      };
    }
    case "app_set_layout":
      return {
        ...base,
        action: message("permission.action.appControl.setLayout"),
        title: message("permission.title.appControl.setLayout"),
        targets: describeLayout(input),
      };
    case "app_change_setting": {
      const checked = validateAppControlSetting(input?.key, input?.value);
      const settingId = checked.ok ? SETTING_IDS[checked.key] : undefined;
      return {
        ...base,
        action: message("permission.action.appControl.changeSetting"),
        title:
          checked.ok && settingId
            ? message(`${settingId}.title`, { value: String(checked.value) })
            : message("permission.title.appControl.changeSettingUnknown"),
        targets:
          checked.ok && settingId
            ? [target("text", "permission.target.setting", `${checked.key} = ${String(checked.value)}`)]
            : [],
        highRisk: true,
      };
    }
    default:
      return { ...base, action: message("permission.action.appControl.read"), title: message("permission.title.appControl.read"), targets: [] };
  }
}
