// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Main-side MCP bridge relay and approval gating for the 8-tool Issue toolkit
// (specs/unified-issues-hub.md). Electron-free: Main only relays and asks the user before writes.
import {
  mcpBridgeError,
  type McpBridgeClientInfo,
  type McpBridgeWorkspace,
} from "@orvlet/shared/mcp-bridge";
import type { McpBridgeIssueMethod } from "@orvlet/shared/mcp-bridge-issues";
import type { McpBridgeRelay } from "./mcpBridgeRelay.js";
import { McpBridgeRequestError } from "./mcpBridgeServer.js";

export interface McpBridgeIssueApproval {
  client: McpBridgeClientInfo;
  method: McpBridgeIssueMethod;
  action: string;
  detail: string;
  externalMutation: boolean;
}

export interface McpBridgeIssueDeps {
  relay: Pick<McpBridgeRelay, "windows" | "ask">;
  workspaces(signal: AbortSignal): Promise<Array<{ windowId: number; workspace: McpBridgeWorkspace }>>;
  /** Shows the native confirmation sheet on a window; resolves true only for explicit approval. */
  confirmIssue?(windowId: number, request: McpBridgeIssueApproval, signal: AbortSignal): Promise<boolean>;
  log(message: string): void;
  approvalTimeoutMs?: number;
}

const APPROVAL_TIMEOUT_MS = 50_000;

const WRITE_METHODS = new Set<McpBridgeIssueMethod>([
  "issues.create",
  "issues.comment",
  "issues.setState",
  "issues.link",
  "issues.unlink",
]);

const EXTERNAL_MUTATIONS = new Set<McpBridgeIssueMethod>([
  "issues.create",
  "issues.comment",
  "issues.setState",
]);

export function isIssueBridgeMethod(method: string): method is McpBridgeIssueMethod {
  return method.startsWith("issues.");
}

function refuse(code: Parameters<typeof mcpBridgeError>[0], message: string): never {
  throw new McpBridgeRequestError(mcpBridgeError(code, message));
}

function describeIssueApproval(
  method: McpBridgeIssueMethod,
  params: Record<string, unknown>,
  client: McpBridgeClientInfo,
): McpBridgeIssueApproval {
  const caller = client.name.trim() || "an app";
  const target = String(params.url ?? params.key ?? params.projectId ?? "the active project");
  const scopedTarget = typeof params.scope === "string" ? `${target} in ${params.scope}` : target;
  const externalMutation = EXTERNAL_MUTATIONS.has(method);
  switch (method) {
    case "issues.create":
      return {
        client,
        method,
        externalMutation,
        action: `Allow ${caller} to create a new external issue?`,
        detail: `Project: ${String(params.projectId ?? "(active project)")}\nScope: ${String(params.scope ?? "(project default)")}\nTitle: ${String(params.title ?? "").slice(0, 200)}\n\nThis sends a write request to the project's configured issue tracker.`,
      };
    case "issues.comment":
      return {
        client,
        method,
        externalMutation,
        action: `Allow ${caller} to post a comment on ${scopedTarget}?`,
        detail: `${String(params.body ?? "").slice(0, 400)}\n\nThis posts a comment to the external issue tracker.`,
      };
    case "issues.setState":
      return {
        client,
        method,
        externalMutation,
        action: `Allow ${caller} to change the state of ${scopedTarget} to “${String(params.state ?? "")}”?`,
        detail: `Target: ${scopedTarget}\nNew state: ${String(params.state ?? "")}\n\nThis updates the issue state in the external tracker.`,
      };
    case "issues.link":
      return {
        client,
        method,
        externalMutation,
        action: `Allow ${caller} to link ${scopedTarget} to a task?`,
        detail: `Issue: ${scopedTarget}\nThread: ${String(params.threadId ?? "(active thread)")}\n\nOnly Orvlet's local thread↔issue link index changes.`,
      };
    case "issues.unlink":
      return {
        client,
        method,
        externalMutation,
        action: `Allow ${caller} to unlink ${scopedTarget} from a task?`,
        detail: `Issue: ${scopedTarget}\nThread: ${String(params.threadId ?? "(active thread)")}\n\nThe external issue is not modified.`,
      };
    default:
      return { client, method, externalMutation: false, action: "", detail: "" };
  }
}

async function resolveTargetWindow(
  deps: McpBridgeIssueDeps,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<number> {
  const projectId = typeof params.projectId === "string" ? params.projectId : undefined;
  if (projectId) {
    const match = (await deps.workspaces(signal)).find((entry) => entry.workspace.workspace === projectId);
    if (match) return match.windowId;
  }
  const windowId = deps.relay.windows()[0];
  if (windowId === undefined) refuse("unavailable", "No Orvlet window is open.");
  return windowId;
}

async function approveWrite(
  deps: McpBridgeIssueDeps,
  windowId: number,
  method: McpBridgeIssueMethod,
  params: Record<string, unknown>,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
): Promise<void> {
  if (!deps.confirmIssue) {
    refuse("unavailable", "Orvlet cannot ask you to approve this issue change right now. Nothing was changed.");
  }
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), deps.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS);
  const onAbort = () => timeout.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const request = describeIssueApproval(method, params, client);
    const approved = await deps.confirmIssue(windowId, request, timeout.signal);
    if (!approved) {
      refuse(
        "refused",
        timeout.signal.aborted
          ? "Nobody approved the issue change in Orvlet. Nothing was changed."
          : "The user did not approve the issue change in Orvlet. Nothing was changed.",
      );
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function handleIssueBridgeMethod(
  deps: McpBridgeIssueDeps,
  method: McpBridgeIssueMethod,
  params: unknown,
  client: McpBridgeClientInfo,
  signal: AbortSignal,
): Promise<unknown> {
  const record = (params ?? {}) as Record<string, unknown>;
  const windowId = await resolveTargetWindow(deps, record, signal);
  const needsApproval =
    WRITE_METHODS.has(method) && (EXTERNAL_MUTATIONS.has(method) || record.viaAgent === true);
  if (needsApproval) {
    await approveWrite(deps, windowId, method, record, client, signal);
  }
  const { viaAgent: _viaAgent, ...clean } = record;
  const outcome = await deps.relay.ask(windowId, method, clean, signal);
  if (!outcome.ok) throw new McpBridgeRequestError(outcome.error);
  deps.log(`[mcp-bridge] ${method}`);
  return outcome.result;
}
