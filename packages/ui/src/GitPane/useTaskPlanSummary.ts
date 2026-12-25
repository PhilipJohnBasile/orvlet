// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The finished plan's summary of a task (specs/plan-pr-summary.md): the newest valid WritePlanSummary call in the
// task's conversation, read from the same session projection the Review pane's Last turn scope uses.
import { useEffect, useMemo, useState } from "react";
import { findPlanSummary } from "@orvlet/shared/plan-summary";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { acquireWorkspaceConnection, type WorkspaceConnectionLease } from "@/v4/workspaceConnectionRegistry.js";

export type TaskPlanSummary = NonNullable<ReturnType<typeof findPlanSummary>>;

/** Null without a task, while loading, or when the task has no valid plan summary. */
export function useTaskPlanSummary(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string | null;
  enabled?: boolean;
}): TaskPlanSummary | null {
  const { workspacePath, workspaceIdentity, remoteSessionId, sessionId } = input;
  const resolution = useWorkspaceServicesResolution(workspacePath, remoteSessionId, workspaceIdentity);
  const { orvletAgentService } = resolution.services;
  const platform = useOptionalPlatform();
  const active = (input.enabled ?? true) && resolution.rpcReady && Boolean(sessionId);
  const leaseKey = `${workspaceIdentity?.trim() || workspacePath}\u0000${resolution.remoteSessionId ?? ""}\u0000${sessionId ?? ""}`;
  const [connection, setConnection] = useState<{ key: string; workspace: WorkspaceConnectionLease; session: SessionLease } | null>(null);
  useEffect(() => {
    if (!active || !sessionId) return;
    const workspace = acquireWorkspaceConnection(
      { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(resolution.remoteSessionId ? { remoteSessionId: resolution.remoteSessionId } : {}) },
      orvletAgentService,
      resolution.isRemoteTarget ? undefined : platform?.createLocalMediaPreviewUrl,
    );
    workspace.activateRemoteService();
    const session = workspace.layer.acquire(sessionId);
    setConnection({ key: leaseKey, workspace, session });
    return () => {
      session.release();
      workspace.release();
    };
  }, [active, leaseKey, orvletAgentService, platform?.createLocalMediaPreviewUrl, resolution.isRemoteTarget, resolution.remoteSessionId, sessionId, workspaceIdentity, workspacePath]);
  const current = active && connection?.key === leaseKey ? connection : null;
  const projection = useConversationProjection(current?.session ?? null);
  const snapshot = projection.snapshot?.sessionId === sessionId ? projection.snapshot : null;
  return useMemo(() => (snapshot ? findPlanSummary(snapshot.rows.window as never) : null), [snapshot]);
}
