// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Status-first window title formatter (WS-2E) so taskbar, Window menu, and screen readers surface
 * live task state (`Running`, `Approval needed`, `Input needed`, `Failed`) before the task name.
 */
import { useEffect, useState } from "react";
import type { OrvletTaskMeta, OrvletTaskRuntimeStatus } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { mergeTaskMetaCandidates } from "@/lib/orvletTaskMetaMerge.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import {
  getTaskMeta,
  selectWorkspaceOrvletState,
  useOrvletSessionStore,
} from "@/store/orvletSessionStore.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

export type WindowTaskTitleStatus =
  | "running"
  | "approval"
  | "question"
  | "failed"
  | "stopped"
  | "idle"
  | "done";

const STATUS_PREFIX: Partial<Record<WindowTaskTitleStatus, string>> = {
  running: "Running",
  approval: "Approval needed",
  question: "Input needed",
  failed: "Failed",
  stopped: "Stopped",
};

/** Maps task metadata and runtime phase into a status-first title badge. */
export function deriveWindowTaskTitleStatus(
  meta:
    | Pick<OrvletTaskMeta, "status" | "pendingInteraction" | "completedAt" | "lastError">
    | null
    | undefined,
  runtimeStatus?: OrvletTaskRuntimeStatus | null,
): WindowTaskTitleStatus | null {
  if (!meta && !runtimeStatus) return null;
  if (meta?.pendingInteraction?.kind === "permission") return "approval";
  if (meta?.pendingInteraction?.kind === "userInput") return "question";
  if (meta?.status === "running" || runtimeStatus === "streaming") return "running";
  if (
    meta?.status === "error" ||
    runtimeStatus === "failed" ||
    (Boolean(meta?.lastError) && meta?.status !== "completed" && meta?.status !== "stopped")
  ) {
    return "failed";
  }
  if (meta?.status === "stopped") return "stopped";
  if (meta?.status === "completed" || (meta?.completedAt ?? 0) > 0 || runtimeStatus === "completed") {
    return "done";
  }
  return meta ? "idle" : null;
}

/**
 * Formats a status-first window title such as `"Running · Fix auth — Orvlet"` or
 * `"Approval needed · Deploy script — Orvlet"`.
 */
export function formatStatusFirstWindowTitle(input: {
  status?: WindowTaskTitleStatus | null;
  taskTitle?: string | null;
  appName?: string;
}): string {
  const appName = input.appName?.trim() || "Orvlet";
  const cleanTitle = input.taskTitle?.replace(/\s+/gu, " ").trim() ?? "";
  const prefix = input.status ? STATUS_PREFIX[input.status] : undefined;
  if (prefix && cleanTitle) return `${prefix} · ${cleanTitle} — ${appName}`;
  if (prefix) return `${prefix} — ${appName}`;
  if (cleanTitle) return `${cleanTitle} — ${appName}`;
  return appName;
}

export function useStatusFirstWindowTitle(input: {
  status?: WindowTaskTitleStatus | null;
  taskTitle?: string | null;
  appName?: string;
  enabled?: boolean;
}): void {
  const platform = useOptionalPlatform();
  const formatted = formatStatusFirstWindowTitle(input);
  const enabled = input.enabled !== false;
  useEffect(() => {
    if (!enabled) return;
    if (typeof document !== "undefined") {
      document.title = formatted;
    }
    void platform?.setWindowTitle?.(formatted)?.catch(() => {});
  }, [enabled, formatted, platform]);
}

function readLiveSessionSummary(
  workspacePath: string | null,
  workspaceIdentity: string | null | undefined,
  taskId: string | null,
) {
  if (!workspacePath || !taskId) return null;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  for (const scope of listLiveSessionsIndexes()) {
    const scopeKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
    if (scopeKey !== workspaceKey) continue;
    const match = scope.sessions.find((session) => session.sessionId === taskId);
    if (match) return match;
  }
  return null;
}

/**
 * Mounts `useStatusFirstWindowTitle` for the non-desktop web workbench without ever overriding
 * Main's explicit detached desktop task window titles (`isDesktop` or `isTaskWindow()`).
 */
export function WebWorkbenchWindowTitle({
  enabled,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  isSettingsTabActive = false,
}: {
  enabled: boolean;
  activeWorkspacePath: string | null;
  activeWorkspaceIdentity?: string | null;
  isSettingsTabActive?: boolean;
}): null {
  const activeEnabled = enabled && !isTaskWindow();
  const [_liveTick, setLiveTick] = useState(0);
  useEffect(() => {
    if (!activeEnabled) return;
    return observeAllSessionsIndexes(() => setLiveTick((value) => value + 1));
  }, [activeEnabled]);

  const workspaceState = useOrvletSessionStore((state) =>
    activeWorkspacePath
      ? selectWorkspaceOrvletState(state, activeWorkspacePath, activeWorkspaceIdentity ?? undefined)
      : null,
  );
  const activeTaskId = workspaceState?.activeTaskId ?? null;
  const listTaskMeta =
    workspaceState && activeTaskId ? getTaskMeta(workspaceState, activeTaskId) : null;
  const runtimeStatus =
    workspaceState && activeTaskId
      ? (workspaceState.taskRuntimeByTaskId[activeTaskId]?.status ?? null)
      : null;
  const queryTaskMeta = useTaskQueryCacheStore((state) =>
    activeTaskId && activeWorkspacePath
      ? (state.taskMetaByEntityKey[
          buildTaskEntityKey({
            taskId: activeTaskId,
            workspacePath: activeWorkspacePath,
            workspaceIdentity: activeWorkspaceIdentity ?? undefined,
          })
        ] ?? null)
      : null,
  );
  const mergedMeta = mergeTaskMetaCandidates(listTaskMeta, queryTaskMeta) ?? null;
  const liveSummary = activeEnabled
    ? readLiveSessionSummary(activeWorkspacePath, activeWorkspaceIdentity, activeTaskId)
    : null;
  const effectiveMeta = liveSummary
    ? {
        status:
          liveSummary.phase === "running"
            ? ("running" as const)
            : liveSummary.phase === "error"
              ? ("error" as const)
              : liveSummary.phase === "completedSuccess"
                ? ("completed" as const)
                : liveSummary.phase === "completedInterrupted"
                  ? (mergedMeta?.status === "error" ? ("error" as const) : ("stopped" as const))
                  : mergedMeta?.status,
        pendingInteraction: liveSummary.pendingInteraction
          ? {
              interactionId: liveSummary.pendingInteraction.interactionId,
              kind: liveSummary.pendingInteraction.kind,
              ...(liveSummary.pendingInteraction.toolName
                ? { toolName: liveSummary.pendingInteraction.toolName }
                : {}),
              ...(liveSummary.pendingInteraction.autoResolution
                ? { autoResolution: liveSummary.pendingInteraction.autoResolution }
                : {}),
            }
          : mergedMeta?.pendingInteraction,
        completedAt: mergedMeta?.completedAt,
        lastError: mergedMeta?.lastError,
      }
    : mergedMeta;

  const status = isSettingsTabActive
    ? null
    : deriveWindowTaskTitleStatus(effectiveMeta, runtimeStatus);
  const workspaceFallbackTitle = activeWorkspacePath
    ? activeWorkspacePath.split(/[\\/]/u).filter(Boolean).at(-1) || activeWorkspacePath
    : null;
  const taskTitle = isSettingsTabActive
    ? "Settings"
    : activeTaskId
      ? liveSummary?.title?.trim() || mergedMeta?.title?.trim() || "New task"
      : workspaceFallbackTitle;

  useStatusFirstWindowTitle({
    status,
    taskTitle,
    enabled: activeEnabled,
  });
  return null;
}
