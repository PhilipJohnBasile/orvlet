// Pure rules for Row #1836: moving one or several selected tasks to an open local project
// (specs/sidebar-organization.md, "Move one or several selected tasks to a project").
import {
  isAbsoluteLocalWorkspacePath,
  isRemoteOrCrossEnvironmentWorkspace,
  resolveTaskMoveWorkspaceKey,
} from "@orvlet/shared/task-workspace-move";
import { resolveProjectDisplayName, type ProjectDisplayNames } from "@/lib/projectDisplayName.js";
import { orderProjects, type ProjectPrefs } from "@/lib/projectPrefs.js";
import {
  isWorkspaceTab,
  isWorkspaceTabReadOnly,
  type WindowTabState,
  type WorkspaceTabState,
} from "@/store/tabStore.js";
import type { TaskMutationTarget } from "@/sidebar-tasks/taskMutations.js";

export interface ProjectMoveOption {
  /** Canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`, local path here). */
  key: string;
  workspacePath: string;
  label: string;
  /** True when every selected local task already belongs to this project. */
  isCurrentForAll: boolean;
  /** True when at least one selected local task already belongs to this project. */
  isCurrentForSome: boolean;
}

export const REMOTE_TASK_PROJECT_MOVE_ERROR =
  "Remote and cross-environment tasks cannot be moved to another project.";
export const INVALID_PROJECT_MOVE_DESTINATION_ERROR =
  "Choose a valid local project before moving tasks.";

/** True when a selected task belongs to a remote or cross-environment workspace. */
export function isRemoteTaskTarget(target: TaskMutationTarget): boolean {
  return isRemoteOrCrossEnvironmentWorkspace({
    workspacePath: target.task.workspacePath,
    ...(target.task.workspaceIdentity?.trim()
      ? { workspaceIdentity: target.task.workspaceIdentity.trim() }
      : {}),
    ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
  });
}

/**
 * Open, writable local projects ordered with pinned projects first and archived projects excluded.
 * Remote projects and the No project conversation workspace are never move destinations.
 */
export function listMovableLocalProjects(params: {
  tabs: readonly WindowTabState[];
  displayNames?: ProjectDisplayNames;
  projectPrefs?: ProjectPrefs;
  selectedTargets: readonly TaskMutationTarget[];
}): ProjectMoveOption[] {
  const seen = new Set<string>();
  const localProjectTabs = params.tabs.filter((tab): tab is WorkspaceTabState => {
    if (!isWorkspaceTab(tab)) return false;
    if (tab.workspacePurpose === "conversation") return false;
    if (isWorkspaceTabReadOnly(tab)) return false;
    if (tab.workspaceIdentity?.trim() || tab.remoteSessionId || tab.remoteTarget) return false;
    if (!isAbsoluteLocalWorkspacePath(tab.workspacePath)) return false;
    if (seen.has(tab.workspacePath)) return false;
    seen.add(tab.workspacePath);
    return true;
  });
  const ordered = orderProjects(
    localProjectTabs,
    (tab) => tab.workspacePath,
    params.projectPrefs,
  );
  const localSelectedKeys = params.selectedTargets
    .filter((target) => !isRemoteTaskTarget(target))
    .map((target) =>
      resolveTaskMoveWorkspaceKey({
        workspacePath: target.task.workspacePath,
        workspaceIdentity: target.task.workspaceIdentity,
      }),
    );

  return ordered.map((tab) => {
    const key = tab.workspacePath;
    const isCurrentForSome = localSelectedKeys.some((selectedKey) => selectedKey === key);
    const isCurrentForAll =
      localSelectedKeys.length > 0 && localSelectedKeys.every((selectedKey) => selectedKey === key);
    return {
      key,
      workspacePath: tab.workspacePath,
      label: resolveProjectDisplayName(params.displayNames, tab, tab.label),
      isCurrentForAll,
      isCurrentForSome,
    };
  });
}

export type ProjectMoveSelectionValidation =
  | {
      ok: true;
      actionableTargets: TaskMutationTarget[];
      alreadyInDestinationCount: number;
    }
  | {
      ok: false;
      kind: "empty" | "invalid-destination" | "remote" | "already-in-destination";
      message: string;
    };

/**
 * Validates the selection before sending a bulk move request to the Local Host.
 * Refuses remote/cross-environment tasks and invalid destinations with clear English errors.
 */
export function validateProjectMoveSelection(
  targets: readonly TaskMutationTarget[],
  destination: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
): ProjectMoveSelectionValidation {
  if (targets.length === 0) {
    return { ok: false, kind: "empty", message: "Select at least one task to move." };
  }
  if (
    isRemoteOrCrossEnvironmentWorkspace({
      workspacePath: destination.workspacePath,
      ...(destination.workspaceIdentity?.trim()
        ? { workspaceIdentity: destination.workspaceIdentity.trim() }
        : {}),
      ...(destination.remoteSessionId ? { remoteSessionId: destination.remoteSessionId } : {}),
    })
  ) {
    return {
      ok: false,
      kind: "invalid-destination",
      message: "Tasks cannot be moved to a remote or cross-environment project.",
    };
  }
  if (!isAbsoluteLocalWorkspacePath(destination.workspacePath)) {
    return {
      ok: false,
      kind: "invalid-destination",
      message: INVALID_PROJECT_MOVE_DESTINATION_ERROR,
    };
  }
  if (targets.some(isRemoteTaskTarget)) {
    return { ok: false, kind: "remote", message: REMOTE_TASK_PROJECT_MOVE_ERROR };
  }
  const destinationKey = resolveTaskMoveWorkspaceKey(destination);
  const actionableTargets: TaskMutationTarget[] = [];
  let alreadyInDestinationCount = 0;
  for (const target of targets) {
    const sourceKey = resolveTaskMoveWorkspaceKey({
      workspacePath: target.task.workspacePath,
      workspaceIdentity: target.task.workspaceIdentity,
    });
    if (sourceKey === destinationKey) {
      alreadyInDestinationCount += 1;
    } else {
      actionableTargets.push(target);
    }
  }
  if (actionableTargets.length === 0) {
    return {
      ok: false,
      kind: "already-in-destination",
      message: "The selected tasks already belong to that project.",
    };
  }
  return { ok: true, actionableTargets, alreadyInDestinationCount };
}

/** Groups moved tasks by their original source project path so Undo restores each task to its origin. */
export function groupMovedItemsByOriginalProject<T extends { source: { workspacePath: string } }>(
  moved: readonly T[],
): Array<{ workspacePath: string; items: T[] }> {
  const byPath = new Map<string, T[]>();
  for (const item of moved) {
    const list = byPath.get(item.source.workspacePath) ?? [];
    list.push(item);
    byPath.set(item.source.workspacePath, list);
  }
  return [...byPath.entries()].map(([workspacePath, items]) => ({ workspacePath, items }));
}
