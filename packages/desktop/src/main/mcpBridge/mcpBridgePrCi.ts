// Main-side handler for the 18-tool Agent PR, CI, Stack-Merge & Review-Guide MCP toolkit
// (specs/agent-pr-ci-mcp-tools.md). Resolves target windows, enforces subagent PR-watch refusal,
// and requires a native user confirmation sheet before relaying any mutating PR/review/CI/merge/watch call.
// Electron-free.
import {
  MCP_BRIDGE_PR_CI_APPROVAL_METHODS,
  mcpBridgeError,
  type McpBridgeClientInfo,
  type McpBridgeParams,
  type McpBridgePrCiMethod,
  type McpBridgeTask,
  type McpBridgeWorkspace,
} from "@orvlet/shared/mcp-bridge";
import { PR_CI_SUBAGENT_WATCH_REFUSAL } from "@orvlet/shared/pr-ci-mcp";
import type { McpBridgePendingLimit } from "./mcpBridgePendingLimit.js";
import type { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

const PREVIEW_CHARS = 600;
const PR_CI_WINDOW_TIMEOUT_MS = 60_000;

export interface McpBridgePrCiApproval {
  client: McpBridgeClientInfo;
  method: McpBridgePrCiMethod;
  title: string;
  detail: string;
  confirmLabel: string;
  cancelLabel: string;
}

export interface McpBridgePrCiDeps {
  relay: Pick<McpBridgeRelay, "windows" | "ask">;
  pending: McpBridgePendingLimit;
  workspaces(signal: AbortSignal): Promise<Array<{ windowId: number; workspace: McpBridgeWorkspace }>>;
  findTask(taskId: string, signal: AbortSignal): Promise<{ windowId: number; task: McpBridgeTask } | undefined>;
  confirmOnce(
    ask: (signal: AbortSignal) => Promise<boolean>,
    signal: AbortSignal,
    refusals: { declined: string; unanswered: string },
  ): Promise<void>;
  confirmPrCi?(windowId: number, request: McpBridgePrCiApproval, signal: AbortSignal): Promise<boolean>;
  log(message: string, details?: Record<string, unknown>): void;
}

function fail(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

function clientLabel(name: string): string {
  const trimmed = name.replace(/\s+/gu, " ").trim().slice(0, 60);
  return trimmed && trimmed !== "unknown" ? `An app that calls itself “${trimmed}”` : "Another app";
}

function previewText(text: string): string {
  const chars = [...text.trim()];
  if (chars.length <= PREVIEW_CHARS) return chars.join("");
  return `${chars.slice(0, PREVIEW_CHARS - 1).join("")}… (${chars.length.toLocaleString("en-US")} characters total)`;
}

function prLabel(params: Record<string, unknown>): string {
  if (typeof params.number === "number") return `pull request #${params.number}`;
  if (typeof params.url === "string") return params.url;
  return "the current branch's pull request";
}

export function describeMcpBridgePrCiSheet(
  method: McpBridgePrCiMethod,
  params: unknown,
  client: McpBridgeClientInfo,
  projectName: string,
): McpBridgePrCiApproval {
  const who = clientLabel(client.name);
  const record = (params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "pr.create": {
      const p = params as McpBridgeParams<"pr.create">;
      const lines = [
        `Title: ${p.title}`,
        `Base branch: ${p.base ?? "(repository default branch)"}`,
        `Draft: ${p.draft === true ? "Yes" : "No"}`,
        "",
        "Unpushed commits on the current branch will be pushed before opening the pull request.",
      ];
      if (p.body.trim()) lines.push("", previewText(p.body));
      return {
        client,
        method,
        title: `${who} wants to create a pull request in ${projectName}`,
        detail: lines.join("\n"),
        confirmLabel: "Create PR",
        cancelLabel: "Don't Create",
      };
    }
    case "pr.update": {
      const p = params as McpBridgeParams<"pr.update">;
      const changes: string[] = [];
      if (p.title !== undefined) changes.push(`Title: ${p.title}`);
      if (p.body !== undefined) changes.push(`Body: ${previewText(p.body)}`);
      if (p.addLabels) changes.push(`Add labels: ${p.addLabels.join(", ")}`);
      if (p.removeLabels) changes.push(`Remove labels: ${p.removeLabels.join(", ")}`);
      if (p.requestReviewers) changes.push(`Request reviewers: ${p.requestReviewers.join(", ")}`);
      if (p.ready !== undefined) changes.push(p.ready ? "Mark ready for review." : "Convert to draft.");
      if (p.state !== undefined) changes.push(p.state === "closed" ? "Close the pull request." : "Reopen the pull request.");
      return {
        client,
        method,
        title: `${who} wants to update ${prLabel(record)} in ${projectName}`,
        detail: changes.join("\n"),
        confirmLabel: "Update PR",
        cancelLabel: "Don't Update",
      };
    }
    case "pr.respond": {
      const p = params as McpBridgeParams<"pr.respond">;
      const lines: string[] = [];
      lines.push(p.reviewThreadId ? `Review thread: ${p.reviewThreadId}` : "Target: pull request conversation");
      if (p.resolved !== undefined) lines.push(p.resolved ? "Action: resolve thread" : "Action: reopen thread");
      if (p.body) lines.push("", previewText(p.body));
      return {
        client,
        method,
        title: `${who} wants to respond on ${prLabel(record)} in ${projectName}`,
        detail: lines.join("\n"),
        confirmLabel: "Post Response",
        cancelLabel: "Don't Post",
      };
    }
    case "pr.review": {
      const p = params as McpBridgeParams<"pr.review">;
      const lines = [
        `Verdict: ${p.verdict}`,
        `Inline line comments: ${p.comments?.length ?? 0}`,
      ];
      if (p.body?.trim()) lines.push("", previewText(p.body));
      return {
        client,
        method,
        title: `${who} wants to submit a review on ${prLabel(record)} in ${projectName}`,
        detail: lines.join("\n"),
        confirmLabel: "Submit Review",
        cancelLabel: "Don't Submit",
      };
    }
    case "pr.merge": {
      const p = params as McpBridgeParams<"pr.merge">;
      const modeLine =
        p.stack === true && p.auto === true
          ? "Mode: Enable native GitHub stack auto-merge when required checks pass."
          : p.stack === true
          ? "Mode: GitHub stack merge (merges this PR and open layers below it bottom-up, then rebases layers above)."
          : p.auto === true
            ? "Mode: Enable GitHub auto-merge (merges automatically once required checks pass)."
            : "Mode: Merge immediately if exact-head checks and rules pass.";
      return {
        client,
        method,
        title: `${who} wants to merge ${prLabel(record)} in ${projectName}`,
        detail: [
          modeLine,
          `Expected head SHA: ${p.expectedHeadSha}`,
          `Merge method: ${p.method ?? "(repository default)"}`,
          "",
          "The merge is refused if the live head commit moved from expectedHeadSha.",
        ].join("\n"),
        confirmLabel: p.auto === true ? (p.stack === true ? "Enable Stack Auto-Merge" : "Enable Auto-Merge") : p.stack === true ? "Merge Stack" : "Merge PR",
        cancelLabel: "Don't Merge",
      };
    }
    case "ci.rerun": {
      const p = params as McpBridgeParams<"ci.rerun">;
      return {
        client,
        method,
        title: `${who} wants to re-run CI on ${prLabel(record)} in ${projectName}`,
        detail: p.check ? `Check: ${p.check}` : "Re-runs failing GitHub Actions checks on this pull request.",
        confirmLabel: "Re-run CI",
        cancelLabel: "Don't Re-run",
      };
    }
    case "pr.watch": {
      const p = params as McpBridgeParams<"pr.watch">;
      return {
        client,
        method,
        title: `${who} wants to watch ${prLabel(record)} in ${projectName}`,
        detail: [
          `Task: ${p.taskId ?? "(unknown)"}`,
          "Watching polls GitHub on the user-configured interval and can send automated follow-up turns for CI failures, review comments, or merge conflicts.",
          "Auto-merge remains off.",
        ].join("\n"),
        confirmLabel: "Watch PR",
        cancelLabel: "Don't Watch",
      };
    }
    default:
      return {
        client,
        method,
        title: `${who} wants to run ${method} in ${projectName}`,
        detail: prLabel(record),
        confirmLabel: "Allow",
        cancelLabel: "Don't Allow",
      };
  }
}

async function resolveTargetWindow(
  deps: McpBridgePrCiDeps,
  params: { workspace?: string; taskId?: string },
  signal: AbortSignal,
): Promise<{ windowId: number; workspace: string; projectName: string }> {
  const open = await deps.workspaces(signal);
  if (params.workspace) {
    const match = open.find((entry) => entry.workspace.workspace === params.workspace);
    if (!match) fail("not_found", "Open this project in Orvlet first. Orvlet does not open folders for other apps.");
    return { windowId: match.windowId, workspace: match.workspace.workspace, projectName: match.workspace.name };
  }
  if (params.taskId) {
    const found = await deps.findTask(params.taskId, signal);
    if (!found) fail("not_found", "No open Orvlet window has this task.");
    return { windowId: found.windowId, workspace: found.task.workspace, projectName: found.task.project };
  }
  const localProjects = open.filter((entry) => !entry.workspace.noProject && !entry.workspace.remote);
  if (localProjects.length === 1) {
    const only = localProjects[0]!;
    return { windowId: only.windowId, workspace: only.workspace.workspace, projectName: only.workspace.name };
  }
  if (localProjects.length === 0) {
    fail("not_found", "Open a local Git project in Orvlet first.");
  }
  fail("invalid_params", "Multiple projects are open in Orvlet. Pass workspace (from list_workspaces) or task_id.");
}

export async function handlePrCiBridgeMethod(
  deps: McpBridgePrCiDeps,
  method: McpBridgePrCiMethod,
  params: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
  connectionId: number,
): Promise<unknown> {
  const scoped = (params ?? {}) as { workspace?: string; taskId?: string; callerRole?: "agent" | "subagent" };
  // Enforce subagent PR-watch refusal immediately, before showing any sheet or touching a window.
  if ((method === "pr.watch" || method === "pr.unwatch") && scoped.callerRole === "subagent") {
    fail("refused", PR_CI_SUBAGENT_WATCH_REFUSAL);
  }
  const execute = async () => {
    const target = await resolveTargetWindow(deps, scoped, signal);
    if (MCP_BRIDGE_PR_CI_APPROVAL_METHODS.has(method)) {
      const confirmPrCi = deps.confirmPrCi;
      if (!confirmPrCi) {
        fail("unavailable", "Orvlet cannot ask you to approve this pull request action right now. Nothing was changed.");
      }
      const sheet = describeMcpBridgePrCiSheet(method, params, client, target.projectName);
      await deps.confirmOnce(
        (confirmSignal) => confirmPrCi(target.windowId, sheet, confirmSignal),
        signal,
        {
          unanswered: "Nobody approved this pull request action in Orvlet. Nothing was changed.",
          declined: "The user did not approve this pull request action in Orvlet. Nothing was changed.",
        },
      );
      deps.log("[mcp-bridge] pr/ci mutation approved", { method });
    }
    const relayedParams =
      scoped.workspace === undefined ? { ...(params as Record<string, unknown>), workspace: target.workspace } : params;
    const outcome = await deps.relay.ask(
      target.windowId,
      method,
      relayedParams,
      signal,
      undefined,
      undefined,
      PR_CI_WINDOW_TIMEOUT_MS,
    );
    if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
    return outcome.result;
  };
  return MCP_BRIDGE_PR_CI_APPROVAL_METHODS.has(method)
    ? await deps.pending.run("control", connectionId, execute)
    : await execute();
}
