// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Actions of a connector row in the Session info pane (specs/mcp-chat-controls.md, row 2069): which
// buttons a row offers for its state, and the sequential "reconnect every live task" of Settings with
// per-task failure labels. Pure; the pane and the settings page run the effects.
export type ConnectorActionId = "toggle" | "reconnect" | "sign-in" | "edit";

export interface ConnectorActionInput {
  /** The Host's status of the server: connected, connecting, failed, disabled, untrusted, ... */
  status: string | undefined;
  /** False when this chat turned the server off. */
  enabledForChat: boolean;
  failureKind?: string;
  hasAuthorization?: boolean;
}

const SIGN_IN_FAILURES = new Set(["oauth_authorization_failed", "oauth_consent_required", "not_authenticated"]);

export function needsSignIn(input: Pick<ConnectorActionInput, "failureKind" | "hasAuthorization">): boolean {
  return Boolean(input.hasAuthorization) || (input.failureKind !== undefined && SIGN_IN_FAILURES.has(input.failureKind));
}

/**
 * The actions a row offers, in display order. Every row can be turned off or on for this chat; a failed or disconnected
 * server can be reconnected and edited; one that needs OAuth offers Sign in instead of Reconnect.
 */
export function connectorRowActions(input: ConnectorActionInput): ConnectorActionId[] {
  const actions: ConnectorActionId[] = ["toggle"];
  if (!input.enabledForChat) return actions;
  // A server that dropped or exited right after it started reports "disconnected": it can be reconnected too.
  if (input.status === "failed" || input.status === "untrusted" || input.status === "disconnected") {
    if (needsSignIn(input)) actions.push("sign-in");
    else if (input.status === "failed" || input.status === "disconnected") actions.push("reconnect");
    actions.push("edit");
  }
  return actions;
}

export function connectorToggleLabel(enabledForChat: boolean): string {
  return enabledForChat ? "Disable in this chat" : "Enable in this chat";
}

export interface LiveTaskReconnectTarget {
  /** Task title for labelling a failure. */
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ReconnectAllResult {
  attempted: number;
  /** One line per failed task: "<task title>: <message>". */
  failures: string[];
}

/**
 * Reconnects the MCP servers for every live task in turn (one at a time, so a slow server never overlaps
 * another). Tasks of one workspace share its connection pool, so the connect runs once per workspace
 * and its outcome is reported against every task of it. The reconnect may return the names of servers
 * that are still failed after the retry; each becomes a per-task failure. A thrown error is a failure
 * too. A failure names the task by its title.
 */
export async function reconnectAllLiveTasks(
  targets: readonly LiveTaskReconnectTarget[],
  reconnect: (workspace: { workspacePath: string; workspaceIdentity?: string }) => Promise<readonly string[] | void>,
): Promise<ReconnectAllResult> {
  const byWorkspace = new Map<string, LiveTaskReconnectTarget[]>();
  for (const target of targets) {
    const key = target.workspaceIdentity?.trim() || target.workspacePath;
    byWorkspace.set(key, [...(byWorkspace.get(key) ?? []), target]);
  }
  const failures: string[] = [];
  for (const group of byWorkspace.values()) {
    const first = group[0]!;
    let message: string | undefined;
    try {
      const stillFailed = await reconnect({
        workspacePath: first.workspacePath,
        ...(first.workspaceIdentity?.trim() ? { workspaceIdentity: first.workspaceIdentity } : {}),
      });
      if (stillFailed && stillFailed.length > 0) {
        message = `${stillFailed.join(", ")} did not reconnect`;
      }
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    if (message) {
      for (const task of group) failures.push(`${task.title.trim() || "Untitled task"}: ${message}`);
    }
  }
  return { attempted: targets.length, failures };
}
