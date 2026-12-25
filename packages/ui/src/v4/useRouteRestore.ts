// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useRef } from "react";
import { classifyRestoreError, resolveWorkspaceKey } from "@orvlet/shared";
import type { IOrvletAgentService } from "@orvlet/services";
import { logger } from "@/logger.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";

/**
 * Route restore for a task whose read failed (row 2087, specs/route-restore.md).
 * - Timeout or disconnect: the link is kept and the read is retried once each time the Host reports its runtime
 *   available again for this workspace (the Host reconnect signal). No timer, no polling.
 * - The Host's own not-found answer: the task part of the location is dropped and the workspace opens instead,
 *   keeping the workspace identity.
 */
export function useRouteRestore(input: {
  errored: boolean;
  error: string;
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  retry: () => void;
  agentService: Pick<IOrvletAgentService, "onAgentRuntimeLifecycle">;
}): void {
  const { errored, error, sessionId, workspacePath, workspaceIdentity, retry, agentService } = input;
  const read = errored ? classifyRestoreError(error) : null;
  const retryRef = useRef(retry);
  retryRef.current = retry;

  useEffect(() => {
    if (read?.status !== "unavailable" || !agentService.onAgentRuntimeLifecycle) return;
    const workspaceKey = resolveWorkspaceKey({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
    const subscription = agentService.onAgentRuntimeLifecycle((event) => {
      if (event.state !== "available" || event.workspaceKey !== workspaceKey) return;
      logger.info("[route-restore] the Host reconnected; retrying the kept task link", { sessionId });
      retryRef.current();
    });
    return () => subscription.dispose();
  }, [agentService, read?.status, sessionId, workspaceIdentity, workspacePath]);

  const fellBackFor = useRef<string | null>(null);
  useEffect(() => {
    if (read?.status !== "absent" || !sessionId || fellBackFor.current === sessionId) return;
    fellBackFor.current = sessionId;
    useOrvletSessionStore.getState().setActiveTaskId(workspacePath, null, workspaceIdentity);
  }, [read?.status, sessionId, workspaceIdentity, workspacePath]);
}
