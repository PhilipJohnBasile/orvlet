// Outside changes during a per-change review of agent edits (specs/editor-agent-hunk-review.md):
// while a review is active, the file's folder is watched; a disk version that differs from the
// agent's text for longer than the grace period (the agent call may still be on its way) marks the
// review as changed outside, which removes the stale controls. Local workspaces only.
import { useEffect } from "react";
import type { IFileService, IFileWatcherService } from "@orvlet/services";
import type { FileWatchEvent } from "@orvlet/shared";
import { getContainingDirectoryPath } from "@/lib/path.js";
import { toEditorText } from "@/lib/fileEditor.js";
import { useAgentHunkReviewStore } from "./agentHunkReview.js";

export function useAgentHunkDiskWatch(input: {
  active: boolean;
  draftKey: string;
  workspaceRoot: string;
  path: string;
  graceMs: number;
  fileService: Pick<IFileService, "readWorkspaceTextFile">;
  fileWatcherService: Pick<IFileWatcherService, "watch" | "unwatch" | "onDynamicChange"> | null;
}): void {
  const { active, draftKey, workspaceRoot, path, graceMs, fileService, fileWatcherService } = input;
  useEffect(() => {
    const parent = getContainingDirectoryPath(path);
    if (!active || !fileWatcherService || !parent) return;
    let stopped = false;
    let watcherId: string | null = null;
    let subscription: { dispose(): void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const differs = async (): Promise<string | null> => {
      const result = await fileService.readWorkspaceTextFile({ workspaceRoot, path }).catch(() => null);
      if (stopped || result?.status !== "ok") return null;
      const text = toEditorText(result.content);
      const entry = useAgentHunkReviewStore.getState().entries[draftKey];
      return entry && !entry.busy && !entry.external && entry.agentText !== text ? text : null;
    };
    const onChange = (event: FileWatchEvent) => {
      if (event.changedPath && event.changedPath.replace(/\/+$/u, "") !== path) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        // Read after the grace period: only a lasting difference counts.
        void differs().then((text) => {
          if (text !== null) useAgentHunkReviewStore.getState().markExternal(draftKey, text);
        });
      }, graceMs);
    };
    void fileWatcherService
      .watch({ path: parent })
      .then(({ id }) => {
        if (stopped) {
          void fileWatcherService.unwatch({ id }).catch(() => undefined);
          return;
        }
        watcherId = id;
        subscription = fileWatcherService.onDynamicChange(id)(onChange);
      })
      .catch(() => undefined);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      subscription?.dispose();
      if (watcherId) void fileWatcherService.unwatch({ id: watcherId }).catch(() => undefined);
    };
  }, [active, draftKey, fileService, fileWatcherService, graceMs, path, workspaceRoot]);
}
