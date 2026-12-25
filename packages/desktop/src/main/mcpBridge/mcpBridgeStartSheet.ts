// The text of the bridge's confirmation sheets — "start a task?", "send a message?", and the
// row-3176 "stop / update this task?" (specs/mcp-server-mode.md). The native
// sheet cannot scroll, so a long prompt is shortened and the sheet says so and gives the whole
// prompt's length. Electron-free.
import type { McpBridgeSendConfirmation, McpBridgeStartConfirmation, McpBridgeTaskControlConfirmation } from "./mcpBridgeController.js";
import { MCP_BRIDGE_TASK_QUEUE_MAX } from "@orvlet/shared/mcp-bridge";

/** Characters of the prompt the sheet shows. */
export const MCP_BRIDGE_PROMPT_PREVIEW_CHARS = 600;

function describeMode(mode: McpBridgeStartConfirmation["mode"]): string {
  return mode === "plan" ? "Plan (no changes)" : "Ask before changes";
}

function clientLabel(name: string): string {
  const trimmed = name.replace(/\s+/gu, " ").trim().slice(0, 60);
  return trimmed && trimmed !== "unknown" ? `An app that calls itself “${trimmed}”` : "Another app";
}

export function describeMcpBridgeStartSheet(request: McpBridgeStartConfirmation): { message: string; detail: string } {
  const total = [...request.prompt].length;
  const shortened = total > MCP_BRIDGE_PROMPT_PREVIEW_CHARS;
  const prompt = shortened
    ? `${[...request.prompt].slice(0, MCP_BRIDGE_PROMPT_PREVIEW_CHARS - 1).join("")}…`
    : request.prompt;
  const lines = [`Mode: ${describeMode(request.mode)}. Orvlet asks you before every change the task makes.`, "", prompt];
  if (request.provider || request.model) {
    lines.push("", `Model: ${[request.provider, request.model].filter(Boolean).join(" / ")}.`);
  }
  if (request.delegation) lines.push("", `Parent task: ${request.delegation.parentTaskId}.`);
  if (request.externalAgent) lines.push("", `External agent: ${request.externalAgent.agentId}.${request.externalAgent.useWorktree ? " Its own worktree." : " Shared project."}`);
  if (request.worktree) lines.push("", "New worktree: the task starts on its own branch.");
  if (request.hasOutputSchema) lines.push("", "Structured output: a JSON Schema is attached for this turn.");
  if (request.contextNote) lines.push("", request.contextNote);
  if (shortened) {
    lines.push(
      "",
      `The prompt is shortened here: it has ${total.toLocaleString("en-US")} characters and only the first ${MCP_BRIDGE_PROMPT_PREVIEW_CHARS} are shown. Start Task sends the whole prompt.`,
    );
  }
  return {
    message: `${request.requesterLabel ?? clientLabel(request.client.name)} wants to start a task in ${request.projectName}`,
    detail: lines.join("\n"),
  };
}

/** The "send a message?" sheet for `orvlet send` (specs/mcp-server-mode.md, "Sending a message to a task"). */
export function describeMcpBridgeSendSheet(request: McpBridgeSendConfirmation): { message: string; detail: string } {
  const total = [...request.text].length;
  const shortened = total > MCP_BRIDGE_PROMPT_PREVIEW_CHARS;
  const text = shortened ? `${[...request.text].slice(0, MCP_BRIDGE_PROMPT_PREVIEW_CHARS - 1).join("")}…` : request.text;
  const title = request.taskTitle.replace(/\s+/gu, " ").trim().slice(0, 80) || request.taskId;
  const lines = [
    "The task keeps its current mode. If it is in Full access, the message can lead to changes without asking.",
    "",
    text,
  ];
  if (request.hasOutputSchema) lines.push("", "Structured output: a JSON Schema is attached for this turn.");
  if (request.contextNote) lines.push("", request.contextNote);
  if (shortened) {
    lines.push(
      "",
      `The message is shortened here: it has ${total.toLocaleString("en-US")} characters and only the first ${MCP_BRIDGE_PROMPT_PREVIEW_CHARS} are shown. Send sends the whole message.`,
    );
  }
  return {
    message: `${clientLabel(request.client.name)} wants to send a message to “${title}” in ${request.projectName}`,
    detail: lines.join("\n"),
  };
}

/** The "stop / update this task?" sheet (row 3176, specs/mcp-server-mode.md "Controlling a task from another app"). */
export function describeMcpBridgeControlSheet(request: McpBridgeTaskControlConfirmation): { message: string; detail: string } {
  const title = request.taskTitle.replace(/\s+/gu, " ").trim().slice(0, 80);
  if (request.action === "move") return {
    message: `${clientLabel(request.client.name)} wants to move “${title}” from ${request.projectName}`,
    detail: `Source workspace: ${request.sourceWorkspace}. Destination workspace: ${request.destinationWorkspace}. The task keeps its id and conversation. Active work, pending answers, queued commands and linked tasks refuse the move. Source project allow rules are cleared; no files are moved.`,
  };
  if (request.action === "interrupt") {
    return {
      message: `${clientLabel(request.client.name)} wants to stop “${title}” in ${request.projectName}`,
      detail: "This stops the task's current run, exactly like pressing Stop in the task. The task keeps its conversation and can be started again. Nothing else changes.",
    };
  }
  if (request.action === "queue") {
    const queue = request.queue;
    if (queue && "action" in queue) {
      if (queue.action === "edit") {
        const chars = [...queue.text];
        const shortened = chars.length > MCP_BRIDGE_PROMPT_PREVIEW_CHARS;
        const preview = shortened ? `${chars.slice(0, MCP_BRIDGE_PROMPT_PREVIEW_CHARS - 1).join("")}…` : queue.text;
        const lines = [
          `Queued item: “${queue.queueItemId}”. Any attachments on that queued message stay unchanged.`,
          "",
          preview,
        ];
        if (shortened) {
          lines.push(
            "",
            `The text is shortened here: it has ${chars.length.toLocaleString("en-US")} characters and only the first ${MCP_BRIDGE_PROMPT_PREVIEW_CHARS} are shown.`,
          );
        }
        return {
          message: `${clientLabel(request.client.name)} wants to edit a queued message in “${title}” in ${request.projectName}`,
          detail: lines.join("\n"),
        };
      }
      if (queue.action === "reorder") {
        const destination =
          queue.beforeQueueItemId === null
            ? "to the end of the queue"
            : `before queued item “${queue.beforeQueueItemId}”`;
        return {
          message: `${clientLabel(request.client.name)} wants to reorder the queue of “${title}” in ${request.projectName}`,
          detail: `Moves queued item “${queue.queueItemId}” ${destination}. Nothing is sent or deleted.`,
        };
      }
      return {
        message: `${clientLabel(request.client.name)} wants to steer “${title}” in ${request.projectName} with a queued message`,
        detail: `Promotes queued item “${queue.queueItemId}” immediately into the active turn (Send now / Join). Running commands and background work keep going.`,
      };
    }
    const mode = queue?.mode ?? "send";
    return {
      message: `${clientLabel(request.client.name)} wants to drain the queue of “${title}” in ${request.projectName}`,
      detail:
        mode === "send"
          ? `This sends every message now waiting in the task's message queue, oldest first, like pressing Send now (Join) on each one. They reach the task in order and nothing is deleted. One request drains at most ${MCP_BRIDGE_TASK_QUEUE_MAX} messages.`
          : `This deletes every message now waiting in the task's message queue, oldest first. None of them is sent. One request drains at most ${MCP_BRIDGE_TASK_QUEUE_MAX} messages.`,
    };
  }
  if (request.action === "config") {
    const config = request.config ?? {};
    const changes: string[] = [];
    if (config.model !== undefined) {
      changes.push(
        `New model: “${config.model.providerId}/${config.model.modelId}”${config.model.reasoningLevel ? ` (${config.model.reasoningLevel})` : ""}. Its next requests use it; the model must be one you enabled in Orvlet.`,
      );
    }
    if (config.mode !== undefined) changes.push(`New permission mode: “${config.mode}”. The task's own tool approvals still apply.`);
    return {
      message: `${clientLabel(request.client.name)} wants to change “${title}” in ${request.projectName}`,
      detail: [...changes, "", "Only the changes listed here happen; the conversation is not affected."].join("\n"),
    };
  }
  const update = request.update ?? {};
  const changes: string[] = [];
  if (update.tags !== undefined) changes.push(update.tags.length ? `Replace tags with: ${update.tags.map((tag) => JSON.stringify(tag)).join(", ")}.` : "Clear all tags.");
  if (update.title !== undefined) changes.push(`New title: “${update.title.replace(/\s+/gu, " ").trim().slice(0, 200)}”.`);
  if (update.pinned !== undefined) changes.push(update.pinned ? "Pins the task in the sidebar." : "Unpins the task in the sidebar.");
  if (update.archived !== undefined) changes.push(update.archived ? "Archives the task." : "Restores the task from the archive.");
  return {
    message: `${clientLabel(request.client.name)} wants to update “${title}” in ${request.projectName}`,
    detail: [...changes, "", "Only the changes listed here happen; the run is not affected."].join("\n"),
  };
}