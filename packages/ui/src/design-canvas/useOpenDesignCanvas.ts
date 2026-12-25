// Opens the task's design canvas tab from the side pane's + menu and "Open a tab" launcher
// (specs/design-canvas.md, "Opening"): the same tab as `/design`, through the window's opener.
import { useMemo } from "react";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { DESIGN_CANVAS_TAB_TITLE } from "@/review/useReviewSlashCommands.js";
import { designCanvasOpenerServes, type DesignCanvasOpenScope } from "./designCanvasModel.js";

/** The action, or undefined when there is no open task or the opener serves another workspace. */
export function useOpenDesignCanvas(scope: DesignCanvasOpenScope): (() => void) | undefined {
  const opener = useArtifactOpener();
  const { taskId, workspacePath, workspaceIdentity, remoteSessionId } = scope;
  return useMemo(() => {
    if (
      !opener ||
      !taskId ||
      !designCanvasOpenerServes(opener, { taskId, workspacePath, workspaceIdentity, remoteSessionId })
    ) {
      return undefined;
    }
    return () =>
      opener.open({ kind: "design-canvas", title: DESIGN_CANVAS_TAB_TITLE }, { taskId });
  }, [opener, remoteSessionId, taskId, workspaceIdentity, workspacePath]);
}
