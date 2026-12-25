import {
  effectiveFocusedPaneId,
  V4_PRIMARY_PANE_ID,
  type PaneLayoutSnapshot,
  type PaneWorkspaceScope,
} from "@/v4/paneLayoutStore.js";
import type { WorkspacePurpose } from "@orvlet/shared";
import { selectWorkbenchGroupPaneBinding, type WorkbenchGroup } from "@/v4/workbenchGroupStore.js";

export interface WorkbenchNewTaskTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface SidebarProjectTarget {
  workspacePath: string;
  workspaceIdentity?: string | null;
}

function targetFromScope(scope: PaneWorkspaceScope): WorkbenchNewTaskTarget {
  return {
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity?.trim() ? { workspaceIdentity: scope.workspaceIdentity } : {}),
  };
}

function targetFromProject(project: SidebarProjectTarget): WorkbenchNewTaskTarget {
  return {
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
  };
}

/**
 * The workspace a New task starts in. An explicitly focused group pane or split pane wins. When the
 * active workspace is the No project (conversation) workspace, the project currently shown in the
 * sidebar is the fallback instead (specs/sidebar-organization.md, "New task"); with no project open
 * the No project workspace is still used, so an explicit No project choice keeps working.
 */
export function resolveWorkbenchNewTaskTarget({
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeWorkspacePurpose,
  sidebarProject,
  activeGroup,
  paneLayout,
}: {
  activeWorkspacePath: string | null;
  activeWorkspaceIdentity?: string | null;
  activeWorkspacePurpose?: WorkspacePurpose;
  sidebarProject?: SidebarProjectTarget | null;
  activeGroup: WorkbenchGroup | null;
  paneLayout: PaneLayoutSnapshot;
}): WorkbenchNewTaskTarget | null {
  if (activeGroup) {
    const binding = selectWorkbenchGroupPaneBinding(activeGroup, activeGroup.focusedPaneId);
    if (binding) {
      return targetFromScope(binding.workspaceScope);
    }
  }

  const focusedPaneId = effectiveFocusedPaneId(paneLayout);
  if (focusedPaneId !== V4_PRIMARY_PANE_ID) {
    const binding = paneLayout.panes[focusedPaneId];
    if (binding) {
      return targetFromScope(binding.workspaceScope);
    }
  }

  if (activeWorkspacePath && activeWorkspacePurpose !== "conversation") {
    return {
      workspacePath: activeWorkspacePath,
      ...(activeWorkspaceIdentity?.trim() ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
    };
  }

  if (sidebarProject) {
    return targetFromProject(sidebarProject);
  }

  return activeWorkspacePath
    ? {
        workspacePath: activeWorkspacePath,
        ...(activeWorkspaceIdentity?.trim() ? { workspaceIdentity: activeWorkspaceIdentity } : {}),
      }
    : null;
}
