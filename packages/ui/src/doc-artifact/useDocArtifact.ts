// Builds the DocController for one doc file from the workspace's own services (specs/doc-artifact.md).
import type { IDisposable } from "@orvlet/rpc";
import { useEffect, useState } from "react";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { sendSteerTextToTaskWithReason } from "@/lib/diffCommentSteer.js";
import { getContainingDirectoryPath } from "@/lib/path.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { DocController } from "./docArtifactController.js";

function sameWatchPath(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  return normalize(left) === normalize(right);
}

export function useDocArtifact(target: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  path: string;
}): DocController | null {
  const resolution = useWorkspaceServicesResolution(target.workspacePath, target.remoteSessionId ?? null, target.workspaceIdentity ?? null);
  const files = resolution.services.fileService;
  const agentService = resolution.services.orvletAgentService;
  const [controller, setController] = useState<DocController | null>(null);
  const remoteSessionId = resolution.remoteSessionId ?? target.remoteSessionId;
  const watcher = remoteSessionId ? null : resolution.services.fileWatcherService;
  useEffect(() => {
    if (!files || !agentService) return;
    const request = { workspaceRoot: target.workspacePath, path: target.path };
    const next = new DocController({
      path: target.path,
      file: {
        read: () => files.readWorkspaceTextFile(request),
        write: (content, expectedSha256) => files.writeWorkspaceTextFile({ ...request, content, expectedSha256 }),
      },
      sendToAgent: (text) =>
        sendSteerTextToTaskWithReason({
          agentService,
          scope: {
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
          },
          taskId: target.taskId,
          text,
          label: "doc-artifact",
        }),
    });
    setController(next);
    void next.load();
    const onFocus = () => void next.load();
    window.addEventListener("focus", onFocus);
    // Reload when the file changes on disk: an approved agent Write lands while the pane is open and the
    // user did not touch the file, so the watched parent directory is what reports it (local workspaces).
    let stopWatching: (() => void) | null = null;
    const parent = getContainingDirectoryPath(target.path);
    if (watcher && parent) {
      let cancelled = false;
      let watcherId: string | null = null;
      let subscription: IDisposable | null = null;
      void watcher
        .watch({ path: parent })
        .then(({ id }) => {
          if (cancelled) {
            void watcher.unwatch({ id }).catch(() => undefined);
            return;
          }
          watcherId = id;
          subscription = watcher.onDynamicChange(id)((event) => {
            if (!event.changedPath || sameWatchPath(event.changedPath, target.path)) void next.load();
          });
        })
        .catch(() => undefined);
      stopWatching = () => {
        cancelled = true;
        subscription?.dispose();
        subscription = null;
        if (watcherId) void watcher.unwatch({ id: watcherId }).catch(() => undefined);
        watcherId = null;
      };
    }
    // Reload when the task leaves an active phase: its approved Write may have changed the file. This also
    // covers remote workspaces, where the local file watcher does not apply.
    const targetKey = target.workspaceIdentity?.trim() || target.workspacePath;
    const isActive = () =>
      listLiveSessionsIndexes().some(
        (index) =>
          (index.workspaceIdentity?.trim() || index.workspacePath) === targetKey &&
          index.sessions.some((s) => s.sessionId === target.taskId && (s.phase === "running" || s.phase === "prewarming")),
      );
    let wasActive = isActive();
    const stopObserving = observeAllSessionsIndexes(() => {
      const active = isActive();
      if (wasActive && !active) void next.load();
      wasActive = active;
    });
    return () => {
      stopWatching?.();
      stopObserving();
      window.removeEventListener("focus", onFocus);
      next.dispose();
    };
  }, [files, agentService, watcher, target.workspacePath, target.workspaceIdentity, remoteSessionId, target.path, target.taskId]);
  return controller;
}
