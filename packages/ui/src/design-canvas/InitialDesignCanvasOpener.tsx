// A task window opened with `view: "design"` (specs/design-canvas.md, "Opening") opens the design
// canvas tab once its task is the active task. Read from the page URL Main loads the window with.
import { useEffect, useRef } from "react";
import type { TaskWindowViewRequest } from "@orvlet/shared";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { DESIGN_CANVAS_TAB_TITLE } from "@/review/useReviewSlashCommands.js";

export function readInitialDesignView(search: string): { taskId: string } | null {
  try {
    const params = new URLSearchParams(search);
    const taskId = params.get("initialTaskId")?.trim();
    return params.get("initialView") === "design" && taskId ? { taskId } : null;
  } catch {
    return null;
  }
}

export function matchesDesignCanvasViewRequest(
  activeTaskId: string | null,
  activeWorkspacePath: string | undefined,
  activeWorkspaceIdentity: string | undefined,
  activeRemoteSessionId: string | undefined,
  request: TaskWindowViewRequest,
): boolean {
  const activeWorkspaceKey = activeWorkspaceIdentity?.trim() || activeWorkspacePath;
  const requestWorkspaceKey = request.workspaceIdentity?.trim() || request.workspacePath;
  return Boolean(
    activeTaskId &&
    activeWorkspacePath &&
    request.view === "design" &&
    request.taskId === activeTaskId &&
    request.workspacePath === activeWorkspacePath &&
    requestWorkspaceKey === activeWorkspaceKey &&
    request.remoteSessionId === activeRemoteSessionId,
  );
}

export function InitialDesignCanvasOpener({ activeTaskId }: { activeTaskId: string | null }) {
  const opener = useArtifactOpener();
  const platform = usePlatform();
  const done = useRef(false);
  useEffect(() => {
    if (done.current || !opener?.available || !activeTaskId || !isTaskWindow()) return;
    const initial = readInitialDesignView(typeof location === "undefined" ? "" : location.search);
    if (!initial || initial.taskId !== activeTaskId) return;
    done.current = true;
    opener.open(
      { kind: "design-canvas", title: DESIGN_CANVAS_TAB_TITLE },
      { taskId: activeTaskId },
    );
  }, [activeTaskId, opener]);

  useEffect(() => {
    if (!opener?.available || !activeTaskId || !isTaskWindow()) return;
    return platform.onTaskWindowViewRequested?.((request) => {
      if (
        matchesDesignCanvasViewRequest(
          activeTaskId,
          opener.workspacePath,
          opener.workspaceIdentity,
          opener.remoteSessionId,
          request,
        )
      ) {
        opener.open(
          { kind: "design-canvas", title: DESIGN_CANVAS_TAB_TITLE },
          { taskId: activeTaskId },
        );
        platform.acknowledgeTaskWindowViewApplied?.(request);
      }
    });
  }, [activeTaskId, opener, platform]);
  return null;
}
