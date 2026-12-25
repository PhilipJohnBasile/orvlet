// Pure logic for the overall workflow group. Split out of the component file to keep max-lines at 400,
// It also makes these React checks easy to identify.
import { resolveWorkspaceKey, type OrvletSavedWorkflowRun } from "@orvlet/shared";
import type { OrvletAgentSavedWorkflowTarget } from "@orvlet/services";
import type { AutomationWorkspaceOption } from "@/settings/automationWorkspaceOptions.js";
import type { SavedWorkflowProjectTarget } from "@/settings/saved-workflows/savedWorkflowContract.js";
import type { SavedWorkflowRunProject } from "@/settings/saved-workflows/SavedWorkflowRunHistoryPanel.js";

/** Payload count for the whole-archive RPC: used when no workspace or service is selected. */
export const GLOBAL_SAVED_WORKFLOW_TARGET: OrvletAgentSavedWorkflowTarget = { scope: "global" };

/** The end of the path (via `/` and `\\`), used to open an unopened project's label. */
function basenameOfPath(path: string): string {
  return (
    path
      .replace(/[\\/]+$/u, "")
      .split(/[\\/]/u)
      .filter(Boolean)
      .pop() ?? path
  );
}

/** "Modified »" / "Create via dialog" is the starting point: the most recently active local project, not the first local project among the candidates; null if there is none. */
export function resolveGlobalActionTarget(
  localProjects: readonly AutomationWorkspaceOption[],
  activeProjectKey: string | null,
): SavedWorkflowProjectTarget | null {
  const active = localProjects.find((project) => resolveWorkspaceKey(project) === activeProjectKey);
  const target = active ?? localProjects[0];
  if (!target) return null;
  return {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };
}

/** Which local project has been opened for the current cwd (compared literally against the absolute path). */
export function findProjectByCwd(
  localProjects: readonly AutomationWorkspaceOption[],
  cwd: string | undefined,
): AutomationWorkspaceOption | null {
  if (!cwd) return null;
  return localProjects.find((project) => project.workspacePath === cwd) ?? null;
}

/**
 * Project column for each row of the detail page's run history (global archive across cwds): if the cwd's project has been opened → the project label, and "view instances" is available;
 * otherwise the `basename(cwd)` as the label with the full path as the title, and "view instances" is not available; with no cwd, the project line is not rendered at all.
 */
export function buildGlobalRunProjectResolver(
  localProjects: readonly AutomationWorkspaceOption[],
): (run: OrvletSavedWorkflowRun) => SavedWorkflowRunProject | null {
  return (run) => {
    if (!run.cwd) return null;
    const project = findProjectByCwd(localProjects, run.cwd);
    if (project) {
      return { label: project.label, title: run.cwd, canOpen: true };
    }
    return { label: basenameOfPath(run.cwd), title: run.cwd, canOpen: false };
  };
}
