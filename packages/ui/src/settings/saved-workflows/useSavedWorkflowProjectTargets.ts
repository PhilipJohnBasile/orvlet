import { useMemo } from "react";
import type { OrvletAgentWorkspaceTarget } from "@orvlet/services";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import type { SavedWorkflowProjectTarget } from "@/settings/saved-workflows/savedWorkflowContract.js";
import type { SavedWorkflowLaunchTarget } from "@/settings/saved-workflows/useSavedWorkflowLauncher.js";

interface SavedWorkflowProjectTargets {
  /** RPC target (including remoteSessionId) on which store / service methods are called. */
  target: OrvletAgentWorkspaceTarget;
  /** Coordinates for the send-to-conversation / open-instance project: only workspacePath + identity (does not carry remoteSessionId). */
  projectTarget: SavedWorkflowProjectTarget;
  /** Direct-launch connection coordinates: additionally carries remoteSessionId, determining the endpoint the conversation connects to and the navigation targets. */
  launchTarget: SavedWorkflowLaunchTarget;
}

/**
 * Three sets of coordinates used by a project group (all operations are performed against **this project**'s
 * target). Among them, the one carrying remoteSessionId is on top; references stay stable when they depend on constants, for memo / effect dependencies.
 */
export function useSavedWorkflowProjectTargets(
  project: Pick<AutomationWorkspaceOption, "workspacePath" | "workspaceIdentity">,
  remoteSessionId: string | null,
): SavedWorkflowProjectTargets {
  const target = useMemo<OrvletAgentWorkspaceTarget>(
    () => ({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity?.trim()
        ? { workspaceIdentity: project.workspaceIdentity }
        : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [project.workspacePath, project.workspaceIdentity, remoteSessionId],
  );
  const projectTarget = useMemo<SavedWorkflowProjectTarget>(
    () => ({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
    }),
    [project.workspacePath, project.workspaceIdentity],
  );
  const launchTarget = useMemo<SavedWorkflowLaunchTarget>(
    () => ({
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [project.workspacePath, project.workspaceIdentity, remoteSessionId],
  );
  return { target, projectTarget, launchTarget };
}
