// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → MCP: reconnect the servers for every live task of this window in turn, naming each failed
// task by its title (specs/mcp-chat-controls.md, row 2069). Local projects only: a remote project's
// connections belong to its own Host.
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { reconnectAllLiveTasks, type LiveTaskReconnectTarget } from "@/session-info/connectorActions.js";
import { listLiveSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

/** Tasks of local projects that are running, starting or holding background work or a request. */
export function collectLiveTaskTargets(indexes: ReturnType<typeof listLiveSessionsIndexes>): LiveTaskReconnectTarget[] {
  return indexes
    .filter((index) => !index.endpointKey)
    .flatMap((index) =>
      index.sessions
        .filter(
          (session) =>
            session.phase === "running" ||
            session.phase === "prewarming" ||
            session.hasBackgroundWork ||
            Boolean(session.pendingInteraction),
        )
        .map((session) => ({
          title: session.title,
          workspacePath: index.workspacePath,
          ...(index.workspaceIdentity ? { workspaceIdentity: index.workspaceIdentity } : {}),
        })),
    );
}

export function McpReconnectOpenTasks() {
  const services = useOptionalServices();
  const [busy, setBusy] = useState(false);
  const mcpSyncService = services?.mcpSyncService;
  if (!mcpSyncService) return null;
  const run = async () => {
    const targets = collectLiveTaskTargets(listLiveSessionsIndexes());
    if (targets.length === 0) {
      toast("No task is running, so there is nothing to reconnect. Servers connect when a task needs them.");
      return;
    }
    setBusy(true);
    try {
      const result = await reconnectAllLiveTasks(targets, async (workspace) => {
        const statuses = await mcpSyncService.listWorkspaceMcpServerStatuses({ ...workspace, mode: "connect" });
        return Object.entries(statuses.statuses)
          .filter(([, status]) => status.status === "failed" || status.status === "disconnected")
          .map(([server]) => server);
      });
      if (result.failures.length === 0) {
        toast(`Reconnected the MCP servers for ${result.attempted} ${result.attempted === 1 ? "task" : "tasks"}.`);
      } else {
        logger.warn("[mcp] reconnect for open tasks had failures", { failed: result.failures.length });
        toast(`Could not reconnect for ${result.failures.length} of ${result.attempted} tasks. ${result.failures.join(" ")}`, { variant: "warning" });
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run()} data-testid="mcp-reconnect-open-tasks">
      {busy ? "Reconnecting…" : "Reconnect for open tasks"}
    </Button>
  );
}
