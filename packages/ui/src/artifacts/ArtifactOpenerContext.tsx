import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ArtifactTarget, OpenArtifactRequest } from "./artifactSidePaneTab.js";

/**
 * Lets conversation rows offer "Open as artifact" / "Open app" without threading a callback through
 * every conversation component. The provider binds the window's current workspace and task.
 */
export interface ArtifactOpener {
  /** Whether the host can render artifacts (desktop with the artifact sandbox). */
  readonly available: boolean;
  /** Current conversation owner; captured evidence review is fenced to this task. */
  readonly taskId?: string | null;
  /** The window's current workspace (plugin views are listed for it). */
  readonly workspacePath?: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
  /** The task runs on another computer (a remote workspace session). */
  readonly remote?: boolean;
  open(target: ArtifactTarget, options?: { taskId?: string }): void;
}

const ArtifactOpenerContext = createContext<ArtifactOpener | null>(null);

export function ArtifactOpenerProvider(props: {
  available: boolean;
  taskId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  onOpen: (request: OpenArtifactRequest) => void;
  children: ReactNode;
}) {
  const { available, taskId, workspacePath, workspaceIdentity, remoteSessionId, onOpen } = props;
  const value = useMemo<ArtifactOpener>(
    () => ({
      available,
      taskId,
      workspacePath,
      ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(remoteSessionId ? { remote: true } : {}),
      open(target, options) {
        const resolvedTaskId = options?.taskId ?? taskId;
        if (!available || !resolvedTaskId) return;
        onOpen({
          taskId: resolvedTaskId,
          workspacePath,
          ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          // A task's live session id is its task id; MCP Apps run against that session.
          target:
            target.kind === "mcp-app" && !target.sessionId
              ? { ...target, sessionId: resolvedTaskId }
              : target,
        });
      },
    }),
    [available, onOpen, remoteSessionId, taskId, workspaceIdentity, workspacePath],
  );
  return (
    <ArtifactOpenerContext.Provider value={value}>{props.children}</ArtifactOpenerContext.Provider>
  );
}

export function useArtifactOpener(): ArtifactOpener | null {
  return useContext(ArtifactOpenerContext);
}
